import * as cheerio from 'cheerio';
import type { Job } from '../types.js';
import type { SearchConfig } from './adzuna.js';
import { normalizeJob } from './normalize.js';

/**
 * Strips HTML tags (including malformed markup) and decodes HTML entities
 * from Jooble snippet text while preserving readable punctuation.
 */
export function cleanJoobleSnippet(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const decoded = cheerio.load(raw).text();
  const cleaned = decoded.replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
  return cleaned || null;
}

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

export interface JoobleRegionalKeys {
  defaultKey?: string;
  inKey?: string;
  aeKey?: string;
}

export interface JoobleRegionRoute {
  region: 'in' | 'ae' | 'remote';
  host: 'in.jooble.org' | 'ae.jooble.org' | 'jooble.org';
  envVar: 'JOOBLE_IN_API_KEY' | 'JOOBLE_AE_API_KEY' | 'JOOBLE_API_KEY';
}

const INDIA_LOCATIONS = [
  'chennai',
  'india',
  'bengaluru',
  'bangalore',
  'hyderabad',
  'mumbai',
  'pune',
  'delhi',
];

const UAE_LOCATIONS = ['dubai', 'uae', 'abu dhabi', 'sharjah'];

/**
 * Resolves a search location to its regional Jooble host and API key variable.
 * Returns null for unknown locations so they are skipped rather than routed to US.
 */
export function resolveJoobleRegion(location: string): JoobleRegionRoute | null {
  const normalized = location.trim().toLowerCase();
  if (!normalized) return null;

  if (INDIA_LOCATIONS.some((term) => normalized.includes(term))) {
    return {
      region: 'in',
      host: 'in.jooble.org',
      envVar: 'JOOBLE_IN_API_KEY',
    };
  }

  if (UAE_LOCATIONS.some((term) => normalized.includes(term))) {
    return {
      region: 'ae',
      host: 'ae.jooble.org',
      envVar: 'JOOBLE_AE_API_KEY',
    };
  }

  if (normalized === 'remote' || normalized.includes('remote')) {
    return {
      region: 'remote',
      host: 'jooble.org',
      envVar: 'JOOBLE_API_KEY',
    };
  }

  return null;
}

function getKeyForRegion(
  keys: JoobleRegionalKeys,
  region: JoobleRegionRoute['region']
): string | undefined {
  if (region === 'in') return keys.inKey?.trim() || undefined;
  if (region === 'ae') return keys.aeKey?.trim() || undefined;
  return keys.defaultKey?.trim() || undefined;
}

function sanitizeJoobleError(error: unknown, apiKey: string): string {
  const raw =
    error instanceof Error
      ? `${error.name}: ${error.message}`
      : String(error);
  const withoutKey = apiKey ? raw.split(apiKey).join('[REDACTED]') : raw;
  return withoutKey.replace(/(\/api\/)[^\s/?#]+/gi, '$1[REDACTED]');
}

/**
 * Fetches jobs from regional Jooble REST APIs using search_config.json keywords and locations.
 * Never falls back to the US/global endpoint for India or UAE locations.
 */
export async function fetchJoobleJobs(
  apiKeys: string | JoobleRegionalKeys,
  searchConfig: SearchConfig,
  timeoutMs = 15_000
): Promise<Job[]> {
  const keys: JoobleRegionalKeys =
    typeof apiKeys === 'string' ? { defaultKey: apiKeys } : apiKeys;

  const jobs: Job[] = [];
  const locations =
    searchConfig.locations.length > 0 ? searchConfig.locations : ['Chennai'];

  for (const location of locations) {
    const route = resolveJoobleRegion(location);
    if (!route) {
      console.warn(
        `[jooble] Skipping unknown location "${location}": no regional endpoint configured`
      );
      continue;
    }

    const apiKey = getKeyForRegion(keys, route.region);
    if (!apiKey) {
      console.log(
        `[jooble] source=jooble region=${route.region} host=${route.host} keyConfigured=false location="${location}" jobs=0 (${route.envVar} not configured)`
      );
      continue;
    }

    let locationJobsCount = 0;
    for (const keyword of searchConfig.keywords) {
      try {
        const res = await fetch(`https://${route.host}/api/${apiKey}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: AbortSignal.timeout(timeoutMs),
          body: JSON.stringify({
            keywords: keyword,
            location,
            page: 1,
          }),
        });

        if (!res.ok) {
          console.error(
            `[jooble] ${route.host} API error (${res.status}) for ${keyword}/${location}`
          );
          continue;
        }

        const data: unknown = await res.json();
        if (
          !data ||
          typeof data !== 'object' ||
          !Array.isArray((data as JoobleResponse).jobs)
        ) {
          console.warn(
            `[jooble] ${route.host} returned malformed payload for ${keyword}/${location}`
          );
          continue;
        }

        for (const item of (data as JoobleResponse).jobs ?? []) {
          if (
            !item ||
            typeof item !== 'object' ||
            typeof item.title !== 'string' ||
            !item.title.trim() ||
            typeof item.link !== 'string' ||
            !item.link.trim()
          ) {
            continue;
          }
          locationJobsCount += 1;
          jobs.push(
            normalizeJob({
              title: item.title,
              company:
                typeof item.company === 'string' && item.company.trim()
                  ? item.company
                  : 'Unknown Company',
              location:
                typeof item.location === 'string' && item.location.trim()
                  ? item.location
                  : location,
              source: 'jooble',
              url: item.link,
              description: cleanJoobleSnippet(
                typeof item.snippet === 'string' ? item.snippet : null
              ),
            })
          );
        }
      } catch (error) {
        const message = sanitizeJoobleError(error, apiKey);
        console.error(
          `[jooble] Request failed on ${route.host} for ${keyword}/${location}: ${message}`
        );
      }
    }

    console.log(
      `[jooble] source=jooble region=${route.region} host=${route.host} keyConfigured=true location="${location}" jobs=${locationJobsCount}`
    );
  }

  return jobs;
}
