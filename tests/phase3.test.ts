import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Client } from '@notionhq/client';
import { loadConfig } from '../src/config.js';
import { fetchAdzunaJobs } from '../src/sources/adzuna.js';
import { parseAlertHtml } from '../src/sources/gmailAlerts.js';
import { fetchJoobleJobs } from '../src/sources/jooble.js';
import {
  cleanJobUrl,
  computeJobId,
  extractRecruiterEmail,
  normalizeCompany,
  normalizeJob,
} from '../src/sources/normalize.js';
import { fetchAndDedupeJobs, interleaveBySource } from '../src/jobs/pipeline.js';
import type { SearchConfig } from '../src/sources/adzuna.js';

const fixturesDir = path.resolve(process.cwd(), 'tests/fixtures');

const sampleSearchConfig: SearchConfig = {
  keywords: ['Flutter'],
  locations: ['Chennai'],
  adzunaCountries: ['in'],
  excludedTitleWords: ['intern'],
  scamPhrases: ['registration fee'],
  freeEmailDomains: ['gmail.com'],
  maxJobsPerRun: 40,
};

describe('normalize.ts', () => {
  it('strips tracking params while preserving job-ID query params', () => {
    const cleaned = cleanJobUrl(
      'https://WWW.LinkedIn.com/comm/jobs/view/123/?utm_source=mail&trk=foo&jobId=9988#top'
    );
    expect(cleaned).toBe(
      'https://www.linkedin.com/comm/jobs/view/123/?jobId=9988'
    );
  });

  it('normalizes company names across legal suffixes for cross-source dedupe', () => {
    expect(normalizeCompany('Acme Technologies Pvt. Ltd.')).toBe(
      'acme technologies'
    );
    expect(normalizeCompany('Acme Technologies Inc')).toBe('acme technologies');

    const id1 = computeJobId('Acme Technologies Pvt Ltd', 'Full Stack Developer');
    const id2 = computeJobId('Acme Technologies', 'Full Stack Developer');
    expect(id1).toBe(id2);
  });

  it('extracts recruiter email while ignoring noreply addresses', () => {
    expect(
      extractRecruiterEmail(
        'Do not reply to jobs-noreply@linkedin.com. Send CV to hiring@acme.io'
      )
    ).toBe('hiring@acme.io');
    expect(extractRecruiterEmail('Contact noreply@portal.com')).toBeNull();
  });
});

describe('gmailAlerts HTML parser', () => {
  it('parses LinkedIn alert HTML fixture', () => {
    const html = fs.readFileSync(
      path.join(fixturesDir, 'linkedin_alert.html'),
      'utf8'
    );
    const jobs = parseAlertHtml(html, 'jobalerts-noreply@linkedin.com', 'Job alert');

    expect(jobs).toHaveLength(2);
    expect(jobs[0]).toMatchObject({
      title: 'Full Stack Developer',
      company: 'Acme Technologies Pvt. Ltd.',
      location: 'Chennai, Tamil Nadu, India',
      source: 'linkedin',
      description: null,
      canonicalUrl: 'https://www.linkedin.com/comm/jobs/view/123456/?jobId=123456',
    });
  });

  it('parses Naukri alert HTML fixture', () => {
    const html = fs.readFileSync(
      path.join(fixturesDir, 'naukri_alert.html'),
      'utf8'
    );
    const jobs = parseAlertHtml(html, 'alerts@naukri.com', 'Naukri Job Alert');

    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({
      title: 'Node.js Backend Developer',
      company: 'CloudScale India',
      source: 'naukri',
      canonicalUrl: 'https://www.naukri.com/job-listings-node-js-backend-555',
    });
  });

  it('returns empty array on empty alert HTML', () => {
    const html = fs.readFileSync(
      path.join(fixturesDir, 'empty_alert.html'),
      'utf8'
    );
    expect(parseAlertHtml(html)).toEqual([]);
  });
});

describe('Adzuna and Jooble clients', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('fetches and normalizes Adzuna jobs', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          results: [
            {
              title: 'Flutter Dev',
              company: { display_name: 'AppStudio' },
              location: { display_name: 'Chennai' },
              redirect_url: 'https://adzuna.in/job/1?utm_campaign=x',
              description: 'Apply to hr@appstudio.in',
            },
          ],
        }),
      })
    );

    const jobs = await fetchAdzunaJobs('id', 'key', sampleSearchConfig);
    expect(jobs).toHaveLength(1);
    expect(jobs[0].source).toBe('adzuna');
    expect(jobs[0].recruiterEmail).toBe('hr@appstudio.in');
    expect(jobs[0].canonicalUrl).toBe('https://adzuna.in/job/1');
  });

  it('skips Adzuna gracefully when credentials are absent and allows actions config without Adzuna keys', async () => {
    const cfg = loadConfig('actions', {
      NOTION_TOKEN: 'ntn_test',
      NOTION_JOBS_DB_ID: 'jobs-db',
      NOTION_STATE_DB_ID: 'state-db',
      TELEGRAM_BOT_TOKEN: 'tg-tok',
      TELEGRAM_CHAT_ID: '123',
      GOOGLE_CLIENT_ID: 'gcid',
      GOOGLE_CLIENT_SECRET: 'gcsec',
      GOOGLE_REFRESH_TOKEN: 'grtok',
      GEMINI_API_KEY: 'gem-key',
    });

    expect(cfg.ADZUNA_APP_ID).toBeUndefined();
    expect(cfg.ADZUNA_APP_KEY).toBeUndefined();

    const jobs = await fetchAdzunaJobs('', '', sampleSearchConfig);
    expect(jobs).toEqual([]);
  });

  it('fetches and normalizes Jooble jobs', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          jobs: [
            {
              title: 'React Engineer',
              company: 'WebWorks',
              location: 'Chennai',
              link: 'https://jooble.org/desc/42?utm_source=api',
              snippet: 'React + TypeScript role',
            },
          ],
        }),
      })
    );

    const jobs = await fetchJoobleJobs({ inKey: 'jooble-key' }, sampleSearchConfig);
    expect(jobs).toHaveLength(1);
    expect(jobs[0].source).toBe('jooble');
    expect(jobs[0].canonicalUrl).toBe('https://jooble.org/desc/42');
  });
});

describe('pipeline fetchAndDedupeJobs', () => {
  it('isolates broken sources and deduplicates cross-source and against Notion', async () => {
    const jobFromGmail = normalizeJob({
      title: 'Full Stack Developer',
      company: 'Acme Tech Pvt Ltd',
      location: 'Chennai, TN',
      source: 'linkedin',
      url: 'https://linkedin.com/jobs/view/1',
    });

    const dupFromAdzuna = normalizeJob({
      title: 'Full Stack Developer',
      company: 'Acme Tech',
      location: 'Chennai',
      source: 'adzuna',
      url: 'https://adzuna.in/jobs/999',
    });

    const alreadyInNotion = normalizeJob({
      title: 'Existing Role',
      company: 'OldCo',
      location: 'Remote',
      source: 'jooble',
      url: 'https://jooble.org/jobs/old',
    });

    const query = vi.fn().mockResolvedValueOnce({
      results: [
        {
          object: 'page',
          id: 'existing-page',
          properties: {
            Link: { type: 'url', url: alreadyInNotion.canonicalUrl },
            'Job ID': { type: 'rich_text', rich_text: [{ plain_text: alreadyInNotion.id }] },
          },
        },
      ],
      has_more: false,
      next_cursor: null,
    });

    const mockNotion = { databases: { query } } as unknown as Client;

    const result = await fetchAndDedupeJobs(
      [
        { name: 'gmail', fetch: async () => [jobFromGmail] },
        { name: 'adzuna', fetch: async () => [dupFromAdzuna, alreadyInNotion] },
        {
          name: 'broken',
          fetch: async () => {
            throw new Error('Source timeout');
          },
        },
      ],
      mockNotion,
      'jobs-db',
      90
    );

    expect(result.sourceErrors).toEqual([
      { source: 'broken', error: 'Source timeout' },
    ]);
    expect(result.duplicatesDropped).toBe(2);
    expect(result.jobs).toHaveLength(1);
    expect(result.jobs[0].id).toBe(jobFromGmail.id);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('handles empty Notion DB and multi-page pagination in bulk dedupe', async () => {
    const job1 = normalizeJob({
      title: 'Role One',
      company: 'Alpha',
      location: 'Chennai',
      source: 'jooble',
      url: 'https://jooble.org/1',
    });
    const job2 = normalizeJob({
      title: 'Role Two',
      company: 'Beta',
      location: 'Remote',
      source: 'jooble',
      url: 'https://jooble.org/2',
    });

    // Empty DB
    const emptyQuery = vi.fn().mockResolvedValueOnce({
      results: [],
      has_more: false,
      next_cursor: null,
    });
    const emptyRes = await fetchAndDedupeJobs(
      [{ name: 'jooble', fetch: async () => [job1, job1] }],
      { databases: { query: emptyQuery } } as unknown as Client,
      'jobs-db',
      90
    );
    expect(emptyRes.jobs).toHaveLength(1);
    expect(emptyRes.duplicatesDropped).toBe(1);
    expect(emptyQuery).toHaveBeenCalledTimes(1);

    // Multi-page Notion DB where job2 is on page 2
    const pagedQuery = vi
      .fn()
      .mockResolvedValueOnce({
        results: [
          {
            object: 'page',
            id: 'p1',
            properties: {
              Link: { type: 'url', url: 'https://other.com/x' },
              'Job ID': { type: 'rich_text', rich_text: [{ plain_text: 'other-id' }] },
            },
          },
        ],
        has_more: true,
        next_cursor: 'cursor-2',
      })
      .mockResolvedValueOnce({
        results: [
          {
            object: 'page',
            id: 'p2',
            properties: {
              Link: { type: 'url', url: job2.canonicalUrl },
              'Job ID': { type: 'rich_text', rich_text: [{ plain_text: job2.id }] },
            },
          },
        ],
        has_more: false,
        next_cursor: null,
      });

    const pagedRes = await fetchAndDedupeJobs(
      [{ name: 'jooble', fetch: async () => [job1, job2] }],
      { databases: { query: pagedQuery } } as unknown as Client,
      'jobs-db',
      90
    );
    expect(pagedQuery).toHaveBeenCalledTimes(2);
    expect(pagedRes.jobs.map((j) => j.id)).toEqual([job1.id]);
    expect(pagedRes.duplicatesDropped).toBe(1);
  });

  it('round-robin interleaves uneven sources, empty sources, and single source while preserving order', async () => {
    const j = (title: string, company: string, source: 'linkedin' | 'jooble' | 'naukri') =>
      normalizeJob({
        title,
        company,
        location: 'Chennai',
        source,
        url: `https://example.com/${source}/${title}`,
      });

    const a1 = j('A1', 'CoA1', 'linkedin');
    const a2 = j('A2', 'CoA2', 'linkedin');
    const a3 = j('A3', 'CoA3', 'linkedin');
    const b1 = j('B1', 'CoB1', 'jooble');
    const c1 = j('C1', 'CoC1', 'naukri');
    const c2 = j('C2', 'CoC2', 'naukri');

    expect(interleaveBySource([[a1, a2, a3], [], [b1], [c1, c2]]).map((x) => x.title)).toEqual([
      'A1',
      'B1',
      'C1',
      'A2',
      'C2',
      'A3',
    ]);
    expect(interleaveBySource([[a1, a2]]).map((x) => x.title)).toEqual(['A1', 'A2']);
    expect(interleaveBySource([[], []])).toEqual([]);

    const query = vi.fn().mockResolvedValueOnce({ results: [], has_more: false });
    const res = await fetchAndDedupeJobs(
      [
        { name: 'linkedin', fetch: async () => [a1, a2] },
        { name: 'empty', fetch: async () => [] },
        { name: 'jooble', fetch: async () => [b1] },
      ],
      { databases: { query } } as unknown as Client,
      'jobs-db',
      90
    );
    expect(res.jobs.map((x) => `${x.source}:${x.title}`)).toEqual([
      'linkedin:A1',
      'jooble:B1',
      'linkedin:A2',
    ]);
  });
});
