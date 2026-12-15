import type { Job } from '../types.js';
import { normalizeJob } from './normalize.js';

export interface SearchConfig {
  enableAdzuna?: boolean;
  keywords: string[];
  locations: string[];
  adzunaCountries: string[];
  excludedTitleWords: string[];
  scamPhrases: string[];
  freeEmailDomains: string[];
  maxJobsPerRun: number;
}

interface AdzunaResult {
  title?: string;
  company?: { display_name?: string };
  location?: { display_name?: string };
  redirect_url?: string;
  description?: string;
}

interface AdzunaResponse {
  results?: AdzunaResult[];
}

/**
 * Fetches jobs from the Adzuna Search API using search_config.json keywords and countries.
 */
export async function fetchAdzunaJobs(
  appId: string,
  appKey: string,
  searchConfig: SearchConfig
): Promise<Job[]> {
  if (!appId || !appKey) {
    console.log('[adzuna] Skipped: ADZUNA_APP_ID/ADZUNA_APP_KEY not configured');
    return [];
  }

  const jobs: Job[] = [];
  const countries =
    searchConfig.adzunaCountries.length > 0
      ? searchConfig.adzunaCountries
      : ['in'];

  for (const country of countries) {
    for (const keyword of searchConfig.keywords) {
      const url = new URL(
        `https://api.adzuna.com/v1/api/jobs/${encodeURIComponent(country)}/search/1`
      );
      url.searchParams.set('app_id', appId);
      url.searchParams.set('app_key', appKey);
      url.searchParams.set('what', keyword);
      url.searchParams.set('results_per_page', '15');

      const res = await fetch(url.toString());
      if (!res.ok) {
        throw new Error(`Adzuna API error (${res.status}) for ${country}/${keyword}`);
      }

      const data = (await res.json()) as AdzunaResponse;
      for (const item of data.results ?? []) {
        if (!item.title || !item.redirect_url) continue;
        jobs.push(
          normalizeJob({
            title: item.title,
            company: item.company?.display_name ?? 'Unknown Company',
            location: item.location?.display_name ?? country.toUpperCase(),
            source: 'adzuna',
            url: item.redirect_url,
            description: item.description ?? null,
          })
        );
      }
    }
  }

  return jobs;
}
