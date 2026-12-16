import type { Client } from '@notionhq/client';
import * as cheerio from 'cheerio';
import { getLocalDateAndHour } from '../jobs/summary.js';
import { getState, setState } from '../notion/stateRepo.js';
import type { Job } from '../types.js';
import { normalizeJob } from './normalize.js';

export const REMOTIVE_DAILY_CAP = 4;
const REMOTIVE_STATE_KEY = 'remotive_fetches_today';

export interface RemotiveDailyCapOptions {
  notion: Client;
  stateDbId: string;
  timezone?: string;
  now?: Date;
  limit?: number;
  maxPerDay?: number;
  timeoutMs?: number;
}

interface RemotiveJobItem {
  title?: unknown;
  company_name?: unknown;
  candidate_required_location?: unknown;
  url?: unknown;
  description?: unknown;
}

interface RemotiveResponse {
  jobs?: unknown;
}

function stripHtml(html: string): string {
  return cheerio.load(html).text().replace(/\s+/g, ' ').trim();
}

function formatRemoteLocation(rawLoc: string): string {
  const clean = rawLoc.trim();
  if (!clean) return 'Remote';
  if (/^(worldwide|anywhere|global|remote)$/i.test(clean)) {
    return `Remote (${clean})`;
  }
  return clean;
}

/**
 * Fetches remote software development jobs from Remotive's public API
 * (1 request per run to stay well within documented rate limits).
 */
export async function fetchRemotiveJobs(
  limit = 25,
  timeoutMs = 15_000
): Promise<Job[]> {
  const url = `https://remotive.com/api/remote-jobs?category=software-dev&limit=${limit}`;
  const res = await fetch(url, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: { Accept: 'application/json' },
  });

  if (!res.ok) {
    throw new Error(`Remotive API error (${res.status})`);
  }

  let data: RemotiveResponse;
  try {
    data = (await res.json()) as RemotiveResponse;
  } catch {
    throw new Error('Remotive API returned malformed JSON');
  }

  if (!data || !Array.isArray(data.jobs)) {
    return [];
  }

  const jobs: Job[] = [];
  for (const raw of data.jobs as RemotiveJobItem[]) {
    if (
      typeof raw?.title !== 'string' ||
      !raw.title.trim() ||
      typeof raw?.url !== 'string' ||
      !raw.url.trim()
    ) {
      continue;
    }

    const company =
      typeof raw.company_name === 'string' && raw.company_name.trim()
        ? raw.company_name.trim()
        : 'Unknown Company';
    const rawLocation =
      typeof raw.candidate_required_location === 'string'
        ? raw.candidate_required_location
        : '';
    const rawDesc =
      typeof raw.description === 'string' ? stripHtml(raw.description) : '';

    jobs.push(
      normalizeJob({
        title: raw.title,
        company,
        location: formatRemoteLocation(rawLocation),
        source: 'remotive',
        url: raw.url,
        description: rawDesc || null,
      })
    );
  }

  return jobs;
}

/**
 * Enforces Remotive's recommended daily cap (max 4 requests/day) using
 * persisted Notion State so 5x/day scheduled runs and manual dispatches
 * never exceed the limit.
 */
export async function fetchRemotiveJobsWithDailyCap(
  opts: RemotiveDailyCapOptions
): Promise<Job[]> {
  const {
    notion,
    stateDbId,
    timezone = 'Asia/Kolkata',
    now = new Date(),
    limit = 25,
    maxPerDay = REMOTIVE_DAILY_CAP,
    timeoutMs = 15_000,
  } = opts;

  const { dateIso } = getLocalDateAndHour(now, timezone);
  const raw = await getState(notion, stateDbId, REMOTIVE_STATE_KEY);

  let countToday = 0;
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as { date?: string; count?: number };
      if (parsed.date === dateIso && typeof parsed.count === 'number') {
        countToday = parsed.count;
      }
    } catch {
      countToday = 0;
    }
  }

  if (countToday >= maxPerDay) {
    console.log(
      `[remotive] Daily request cap (${countToday}/${maxPerDay}) reached for ${dateIso}; skipping`
    );
    return [];
  }

  // Record the attempt before calling Remotive so failed/retried calls still count toward the cap.
  await setState(
    notion,
    stateDbId,
    REMOTIVE_STATE_KEY,
    JSON.stringify({ date: dateIso, count: countToday + 1 })
  );

  return fetchRemotiveJobs(limit, timeoutMs);
}
