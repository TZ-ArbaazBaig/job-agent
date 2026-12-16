import * as cheerio from 'cheerio';
import type { Job } from '../types.js';
import { normalizeJob } from './normalize.js';

interface JobicyJobItem {
  jobTitle?: unknown;
  companyName?: unknown;
  jobGeo?: unknown;
  url?: unknown;
  jobDescription?: unknown;
  jobExcerpt?: unknown;
}

interface JobicyResponse {
  jobs?: unknown;
}

function stripHtml(html: string): string {
  return cheerio.load(html).text().replace(/\s+/g, ' ').trim();
}

function formatJobicyLocation(rawGeo: string): string {
  const clean = rawGeo.trim();
  if (!clean) return 'Remote';
  if (/^(anywhere|worldwide|global|remote)$/i.test(clean)) {
    return `Remote (${clean})`;
  }
  return clean;
}

/**
 * Fetches remote software development jobs from Jobicy's public v2 API
 * (1 request per run, capped via `count`).
 */
export async function fetchJobicyJobs(
  count = 20,
  timeoutMs = 15_000
): Promise<Job[]> {
  const url = `https://jobicy.com/api/v2/remote-jobs?count=${count}&industry=dev`;
  const res = await fetch(url, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: { Accept: 'application/json' },
  });

  if (!res.ok) {
    throw new Error(`Jobicy API error (${res.status})`);
  }

  let data: JobicyResponse;
  try {
    data = (await res.json()) as JobicyResponse;
  } catch {
    throw new Error('Jobicy API returned malformed JSON');
  }

  if (!data || !Array.isArray(data.jobs)) {
    return [];
  }

  const jobs: Job[] = [];
  for (const raw of data.jobs as JobicyJobItem[]) {
    if (
      typeof raw?.jobTitle !== 'string' ||
      !raw.jobTitle.trim() ||
      typeof raw?.url !== 'string' ||
      !raw.url.trim()
    ) {
      continue;
    }

    const company =
      typeof raw.companyName === 'string' && raw.companyName.trim()
        ? raw.companyName.trim()
        : 'Unknown Company';
    const rawGeo = typeof raw.jobGeo === 'string' ? raw.jobGeo : '';
    const htmlDesc =
      typeof raw.jobDescription === 'string'
        ? raw.jobDescription
        : typeof raw.jobExcerpt === 'string'
          ? raw.jobExcerpt
          : '';
    const description = htmlDesc ? stripHtml(htmlDesc) : '';

    jobs.push(
      normalizeJob({
        title: raw.jobTitle,
        company,
        location: formatJobicyLocation(rawGeo),
        source: 'jobicy',
        url: raw.url,
        description: description || null,
      })
    );
  }

  return jobs;
}
