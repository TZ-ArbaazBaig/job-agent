import * as cheerio from 'cheerio';
import { google } from 'googleapis';
import type { Client } from '@notionhq/client';
import { getState, setState } from '../notion/stateRepo.js';
import { sendMessage } from '../telegram/bot.js';
import type { Job, JobSource } from '../types.js';
import { normalizeJob } from './normalize.js';

export interface SearchGmailDeps {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  notion: Client;
  stateDbId: string;
  telegramToken?: string;
  telegramChatId?: string;
}

const MAX_STORED_MESSAGE_IDS = 50;

function detectSource(
  fromHeader: string,
  subject: string,
  href: string
): JobSource {
  const combined = `${fromHeader} ${subject} ${href}`.toLowerCase();
  if (combined.includes('naukri')) return 'naukri';
  return 'linkedin';
}

/**
 * Parses job cards from LinkedIn or Naukri alert email HTML.
 * Alert emails usually omit full job descriptions, so description is null.
 */
export function parseAlertHtml(
  html: string,
  fromHeader = '',
  subject = ''
): Job[] {
  const $ = cheerio.load(html);
  const jobs: Job[] = [];
  const seenUrls = new Set<string>();

  // Strategy 1: Structured job card containers (data-job-card, .job-card, tr/div blocks)
  $('[data-job-card], .job-card').each((_, el) => {
    const card = $(el);
    const linkEl = card.find('a[href]').first();
    const url = linkEl.attr('href')?.trim() ?? '';
    const title =
      card.find('.job-title, h2, h3, a').first().text().trim() ||
      linkEl.text().trim();
    const company = card.find('.job-company, .company').first().text().trim();
    const location = card.find('.job-location, .location').first().text().trim();

    if (!title || !url || seenUrls.has(url)) return;
    seenUrls.add(url);

    jobs.push(
      normalizeJob({
        title,
        company: company || 'Unknown Company',
        location: location || 'Not specified',
        source: detectSource(fromHeader, subject, url),
        url,
        description: null,
      })
    );
  });

  if (jobs.length > 0) return jobs;

  // Strategy 2: Fallback anchor scan for LinkedIn / Naukri job links
  $('a[href]').each((_, el) => {
    const anchor = $(el);
    const url = anchor.attr('href')?.trim() ?? '';
    const lowerUrl = url.toLowerCase();
    const isJobLink =
      lowerUrl.includes('linkedin.com/comm/jobs/view') ||
      lowerUrl.includes('linkedin.com/jobs/view') ||
      lowerUrl.includes('naukri.com/job-listings');

    if (!isJobLink || seenUrls.has(url)) return;

    const title = anchor.text().replace(/\s+/g, ' ').trim();
    if (!title || title.length < 3 || /view job|apply now/i.test(title)) return;

    const parentText = anchor
      .closest('tr, div, td, li')
      .text()
      .replace(/\s+/g, ' ')
      .trim();

    let company = 'Unknown Company';
    let location = 'Not specified';

    const afterTitle = parentText.replace(title, '').trim();
    const parts = afterTitle
      .split(/[·•|\-–—]/)
      .map((p) => p.trim())
      .filter(Boolean);
    if (parts[0]) company = parts[0];
    if (parts[1]) location = parts[1];

    seenUrls.add(url);
    jobs.push(
      normalizeJob({
        title,
        company,
        location,
        source: detectSource(fromHeader, subject, url),
        url,
        description: null,
      })
    );
  });

  return jobs;
}

interface GmailPayloadPart {
  mimeType?: string | null;
  body?: { data?: string | null } | null;
  parts?: GmailPayloadPart[] | null;
}

function extractHtmlFromPayload(part?: GmailPayloadPart | null): string {
  if (!part) return '';
  if (part.mimeType === 'text/html' && part.body?.data) {
    return Buffer.from(part.body.data, 'base64url').toString('utf8');
  }
  if (part.parts) {
    for (const child of part.parts) {
      const html = extractHtmlFromPayload(child);
      if (html) return html;
    }
  }
  return '';
}

/**
 * Fetches unread emails with label `job-alerts`, parses jobs, tracks processed message IDs,
 * and warns on Telegram if an alert email yields 0 parsed jobs.
 */
export async function fetchGmailAlertJobs(
  deps: SearchGmailDeps
): Promise<Job[]> {
  const oauth2 = new google.auth.OAuth2(deps.clientId, deps.clientSecret);
  oauth2.setCredentials({ refresh_token: deps.refreshToken });

  const gmail = google.gmail({ version: 'v1', auth: oauth2 });
  const listRes = await gmail.users.messages.list({
    userId: 'me',
    q: 'label:job-alerts is:unread',
    maxResults: 20,
  });

  const messages = listRes.data.messages ?? [];
  if (messages.length === 0) return [];

  const rawProcessed = await getState(
    deps.notion,
    deps.stateDbId,
    'processed_gmail_ids'
  );
  const processedList = rawProcessed
    ? rawProcessed.split(',').map((s) => s.trim()).filter(Boolean)
    : [];
  const processedSet = new Set(processedList);

  const collected: Job[] = [];
  const newlyProcessed: string[] = [];

  for (const msg of messages) {
    const msgId = msg.id;
    if (!msgId || processedSet.has(msgId)) continue;

    const full = await gmail.users.messages.get({
      userId: 'me',
      id: msgId,
      format: 'full',
    });

    const headers = full.data.payload?.headers ?? [];
    const from =
      headers.find((h) => h.name?.toLowerCase() === 'from')?.value ?? '';
    const subject =
      headers.find((h) => h.name?.toLowerCase() === 'subject')?.value ?? '';

    const html = extractHtmlFromPayload(full.data.payload);
    const parsed = html ? parseAlertHtml(html, from, subject) : [];

    if (parsed.length === 0) {
      const warnMsg = `[gmailAlerts] 0 jobs parsed from unread job-alert email "${subject || msgId}"`;
      console.warn(warnMsg);
      if (deps.telegramToken && deps.telegramChatId) {
        await sendMessage(deps.telegramToken, deps.telegramChatId, warnMsg);
      }
    } else {
      collected.push(...parsed);
    }

    newlyProcessed.push(msgId);
    processedSet.add(msgId);
  }

  if (newlyProcessed.length > 0) {
    const updated = [...processedList, ...newlyProcessed].slice(
      -MAX_STORED_MESSAGE_IDS
    );
    await setState(
      deps.notion,
      deps.stateDbId,
      'processed_gmail_ids',
      updated.join(',')
    );
  }

  return collected;
}
