import type { Job } from '../types.js';
import type { SearchConfig } from './adzuna.js';
import { normalizeJob } from './normalize.js';

interface JoobleJobItem {
  title?: string;
  company?: string;
  location?: string;
  link?: string;
  snippet?: string;
}

interface JoobleResponse {
  jobs?: JoobleJobItem[];
}

/**
 * Fetches jobs from the Jooble REST API using search_config.json keywords and locations.
 */
export async function fetchJoobleJobs(
  apiKey: string,
  searchConfig: SearchConfig
): Promise<Job[]> {
  if (!apiKey) {
    throw new Error('JOOBLE_API_KEY not configured');
  }

  const jobs: Job[] = [];
  const locations =
    searchConfig.locations.length > 0 ? searchConfig.locations : ['Chennai'];

  for (const keyword of searchConfig.keywords) {
    for (const location of locations) {
      const res = await fetch(`https://jooble.org/api/${apiKey}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          keywords: keyword,
          location,
          page: 1,
        }),
      });

      if (!res.ok) {
        throw new Error(`Jooble API error (${res.status}) for ${keyword}/${location}`);
      }

      const data = (await res.json()) as JoobleResponse;
      for (const item of data.jobs ?? []) {
        if (!item.title || !item.link) continue;
        jobs.push(
          normalizeJob({
            title: item.title,
            company: item.company ?? 'Unknown Company',
            location: item.location ?? location,
            source: 'jooble',
            url: item.link,
            description: item.snippet ?? null,
          })
        );
      }
    }
  }

  return jobs;
}
