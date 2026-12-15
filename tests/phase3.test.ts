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
import { fetchAndDedupeJobs } from '../src/jobs/pipeline.js';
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

    const jobs = await fetchJoobleJobs('jooble-key', sampleSearchConfig);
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

    const query = vi
      .fn()
      // First job (Full Stack Developer) -> not in Notion
      .mockResolvedValueOnce({ results: [] })
      // Second job (Existing Role) -> found in Notion
      .mockResolvedValueOnce({
        results: [
          {
            object: 'page',
            id: 'existing-page',
            properties: {
              'Job Title': { type: 'title', title: [{ plain_text: 'Existing Role' }] },
              Company: { type: 'rich_text', rich_text: [{ plain_text: 'OldCo' }] },
              Location: { type: 'rich_text', rich_text: [{ plain_text: 'Remote' }] },
              Source: { type: 'select', select: { name: 'jooble' } },
              Link: { type: 'url', url: alreadyInNotion.canonicalUrl },
              'Match Score': { type: 'number', number: 80 },
              'Score Reason': { type: 'rich_text', rich_text: [] },
              Status: { type: 'select', select: { name: 'Notified' } },
              'Applied Date': { type: 'date', date: null },
              'Follow-up Date': { type: 'date', date: null },
              'Send Attempted At': { type: 'date', date: null },
              'Recruiter Email': { type: 'email', email: null },
              'Resume File Name': { type: 'rich_text', rich_text: [] },
              'Resume File ID': { type: 'rich_text', rich_text: [] },
              'Learning Skills Used': { type: 'rich_text', rich_text: [] },
              'Email Subject': { type: 'rich_text', rich_text: [] },
              'Email Body': { type: 'rich_text', rich_text: [] },
              'Job ID': { type: 'rich_text', rich_text: [{ plain_text: alreadyInNotion.id }] },
              'Short ID': { type: 'rich_text', rich_text: [{ plain_text: alreadyInNotion.shortId }] },
              Notes: { type: 'rich_text', rich_text: [] },
            },
          },
        ],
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
  });
});
