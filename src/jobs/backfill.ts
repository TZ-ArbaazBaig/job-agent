import fs from 'node:fs/promises';
import path from 'node:path';
import { google } from 'googleapis';
import type { Client } from '@notionhq/client';
import { loadConfig } from '../config.js';
import type { GmailAuthConfig } from '../mail/reconcile.js';
import { createNotionClient } from '../notion/client.js';
import { createJob, findDuplicateJob } from '../notion/jobsRepo.js';
import { normalizeJob } from '../sources/normalize.js';
import type { Job, JobSource, JobStatus } from '../types.js';

export interface BackfillEntry {
  title: string;
  company: string;
  location: string;
  url: string;
  appliedDate: string;
  status: JobStatus;
  source: JobSource;
}

export interface BackfillReport {
  imported: number;
  skippedDuplicates: number;
  unparsedMails: Array<{ id: string; subject: string }>;
}

/**
 * Extracts role, company, and date from common job-application confirmation emails.
 * Returns null if the email subject/snippet does not match a known pattern.
 */
export function parseConfirmationEmail(
  subject: string,
  snippet: string,
  dateHeader?: string
): BackfillEntry | null {
  const combined = `${subject} — ${snippet}`.replace(/\s+/g, ' ').trim();
  const parsedDate = dateHeader ? new Date(dateHeader) : new Date();
  const appliedDate = Number.isNaN(parsedDate.getTime())
    ? new Date().toISOString().slice(0, 10)
    : parsedDate.toISOString().slice(0, 10);

  const patterns: RegExp[] = [
    /application\s+(?:for|to)\s+(.+?)\s+(?:at|with)\s+([A-Za-z0-9 &.,'-]+)/i,
    /thank you for applying\s+(?:to|for)\s+(.+?)\s+(?:at|with)\s+([A-Za-z0-9 &.,'-]+)/i,
    /your application\s+(?:was sent|submitted)\s+(?:to|at)\s+([A-Za-z0-9 &.,'-]+)\s+(?:for|-)\s+(.+)/i,
  ];

  for (let i = 0; i < patterns.length; i++) {
    const match = combined.match(patterns[i]);
    if (!match) continue;

    const rawTitle = i === 2 ? match[2] : match[1];
    const rawCompany = i === 2 ? match[1] : match[2];
    const title = rawTitle?.replace(/[.,;!?]+$/, '').trim();
    const company = rawCompany?.replace(/[.,;!?]+$/, '').trim();

    if (title && company) {
      const source: JobSource = /naukri/i.test(combined) ? 'naukri' : 'linkedin';
      return {
        title,
        company,
        location: 'Not specified',
        url: '',
        appliedDate,
        status: 'Applied (Portal)',
        source,
      };
    }
  }

  return null;
}

function splitCsvLine(line: string): string[] {
  const cells: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }
    if (ch === ',' && !inQuotes) {
      cells.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

/**
 * Parses CSV with columns: title,company,location,link,date,status
 */
export function parseApplicationsCsv(csvText: string): BackfillEntry[] {
  const lines = csvText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length < 2) return [];

  const header = splitCsvLine(lines[0]).map((h) => h.toLowerCase());
  const idx = (col: string) => header.indexOf(col);

  const titleIdx = idx('title');
  const companyIdx = idx('company');
  const locIdx = idx('location');
  const linkIdx = idx('link');
  const dateIdx = idx('date');
  const statusIdx = idx('status');

  if (titleIdx === -1 || companyIdx === -1) {
    throw new Error('CSV must include "title" and "company" columns');
  }

  const entries: BackfillEntry[] = [];
  for (const line of lines.slice(1)) {
    const cols = splitCsvLine(line);
    const title = cols[titleIdx] ?? '';
    const company = cols[companyIdx] ?? '';
    if (!title || !company) continue;

    entries.push({
      title,
      company,
      location: (locIdx >= 0 ? cols[locIdx] : '') || 'Not specified',
      url: linkIdx >= 0 ? cols[linkIdx] ?? '' : '',
      appliedDate:
        (dateIdx >= 0 ? cols[dateIdx] : '') ||
        new Date().toISOString().slice(0, 10),
      status:
        ((statusIdx >= 0 ? cols[statusIdx] : '') as JobStatus) ||
        'Applied (Portal)',
      source: 'linkedin',
    });
  }

  return entries;
}

/**
 * Imports normalized entries into Notion, deduplicating against existing rows.
 */
export async function importBackfillEntries(
  entries: BackfillEntry[],
  notion: Client,
  jobsDbId: string,
  windowDays = 90
): Promise<{ imported: number; skippedDuplicates: number }> {
  let imported = 0;
  let skippedDuplicates = 0;
  const seenIds = new Set<string>();

  for (const entry of entries) {
    const job: Job = {
      ...normalizeJob({
        title: entry.title,
        company: entry.company,
        location: entry.location,
        source: entry.source,
        url: entry.url,
      }),
      status: entry.status,
      appliedDate: entry.appliedDate,
    };

    if (seenIds.has(job.id)) {
      skippedDuplicates += 1;
      continue;
    }
    seenIds.add(job.id);

    const existing = await findDuplicateJob(
      notion,
      jobsDbId,
      job.canonicalUrl,
      job.id,
      windowDays
    );
    if (existing) {
      skippedDuplicates += 1;
      continue;
    }

    await createJob(notion, jobsDbId, job);
    imported += 1;
  }

  return { imported, skippedDuplicates };
}

/**
 * Searches Gmail for the last 90 days of application confirmation emails and backfills Notion.
 */
export async function backfillFromGmail(
  auth: GmailAuthConfig,
  notion: Client,
  jobsDbId: string,
  windowDays = 90
): Promise<BackfillReport> {
  const oauth2 = new google.auth.OAuth2(auth.clientId, auth.clientSecret);
  oauth2.setCredentials({ refresh_token: auth.refreshToken });
  const gmail = google.gmail({ version: 'v1', auth: oauth2 });

  const q =
    'newer_than:90d ("application submitted" OR "thank you for applying" OR "your application was sent")';
  const listRes = await gmail.users.messages.list({
    userId: 'me',
    q,
    maxResults: 100,
  });

  const messages = listRes.data.messages ?? [];
  const parsedEntries: BackfillEntry[] = [];
  const unparsedMails: Array<{ id: string; subject: string }> = [];

  for (const msg of messages) {
    if (!msg.id) continue;
    const full = await gmail.users.messages.get({
      userId: 'me',
      id: msg.id,
      format: 'metadata',
      metadataHeaders: ['Subject', 'Date'],
    });

    const headers = full.data.payload?.headers ?? [];
    const subject =
      headers.find((h) => h.name?.toLowerCase() === 'subject')?.value ?? '';
    const dateHeader = headers.find(
      (h) => h.name?.toLowerCase() === 'date'
    )?.value;

    const entry = parseConfirmationEmail(
      subject,
      full.data.snippet ?? '',
      dateHeader ?? undefined
    );
    if (entry) {
      parsedEntries.push(entry);
    } else {
      unparsedMails.push({ id: msg.id, subject });
    }
  }

  const { imported, skippedDuplicates } = await importBackfillEntries(
    parsedEntries,
    notion,
    jobsDbId,
    windowDays
  );

  return { imported, skippedDuplicates, unparsedMails };
}

async function main(): Promise<void> {
  const mode = process.argv[2];
  const cfg = loadConfig('phase1');
  const notion = createNotionClient(cfg.NOTION_TOKEN);

  if (mode === 'csv') {
    const filePath = process.argv[3];
    if (!filePath) {
      throw new Error('Usage: npm run import-csv <file.csv>');
    }
    const csvText = await fs.readFile(path.resolve(process.cwd(), filePath), 'utf8');
    const entries = parseApplicationsCsv(csvText);
    const res = await importBackfillEntries(
      entries,
      notion,
      cfg.NOTION_JOBS_DB_ID,
      cfg.DEDUPE_WINDOW_DAYS
    );
    console.log(
      `[import-csv] Report: imported=${res.imported}, skippedDuplicates=${res.skippedDuplicates}`
    );
    return;
  }

  if (
    !cfg.GOOGLE_CLIENT_ID ||
    !cfg.GOOGLE_CLIENT_SECRET ||
    !cfg.GOOGLE_REFRESH_TOKEN
  ) {
    throw new Error('Google OAuth credentials are required for Gmail backfill');
  }

  const report = await backfillFromGmail(
    {
      clientId: cfg.GOOGLE_CLIENT_ID,
      clientSecret: cfg.GOOGLE_CLIENT_SECRET,
      refreshToken: cfg.GOOGLE_REFRESH_TOKEN,
    },
    notion,
    cfg.NOTION_JOBS_DB_ID,
    cfg.DEDUPE_WINDOW_DAYS
  );

  console.log(
    `[backfill] Report: imported=${report.imported}, skippedDuplicates=${report.skippedDuplicates}, unparsedMails=${report.unparsedMails.length}`
  );
  for (const m of report.unparsedMails) {
    console.log(`  - Unparsed [${m.id}]: ${m.subject}`);
  }
}

if (process.argv[1]?.endsWith('backfill.ts') || process.argv[1]?.endsWith('backfill.js')) {
  main().catch((err) => {
    console.error('[backfill] Failed:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
