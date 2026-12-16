import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Client } from '@notionhq/client';
import { scoreAndSaveJobs, type CompactProfile } from '../src/ai/score.js';
import { fetchAndDedupeJobs } from '../src/jobs/pipeline.js';
import type { SearchConfig } from '../src/sources/adzuna.js';
import { fetchJobicyJobs } from '../src/sources/jobicy.js';
import { normalizeJob } from '../src/sources/normalize.js';
import {
  fetchRemotiveJobs,
  fetchRemotiveJobsWithDailyCap,
  REMOTIVE_DAILY_CAP,
} from '../src/sources/remotive.js';

const searchConfig: SearchConfig = {
  keywords: ['Software Engineer', 'Full Stack Developer'],
  locations: ['Chennai', 'Dubai', 'Remote'],
  adzunaCountries: ['in', 'ae'],
  excludedTitleWords: ['intern', 'lead', 'principal', 'staff', 'architect'],
  scamPhrases: ['registration fee'],
  freeEmailDomains: ['gmail.com'],
  maxJobsPerRun: 40,
};

const profile: CompactProfile = {
  name: 'Arbaaz',
  location: 'Chennai',
  coreSkills: ['React.js', 'Node.js', 'TypeScript', 'Flutter'],
  learningSkills: ['Redis'],
  summary: 'Full Stack Developer',
};

describe('Remotive & Jobicy remote sources', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('parses valid Remotive response, strips HTML, and preserves URL', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          jobs: [
            {
              title: 'Full Stack Developer',
              company_name: 'RemoteCo',
              candidate_required_location: 'Worldwide',
              url: 'https://remotive.com/remote-jobs/software-dev/123?utm_source=api',
              description: '<p>Build <b>React</b> &amp; Node.js apps.</p>',
            },
            {
              title: 'Missing URL job',
              company_name: 'SkipCo',
            },
            {
              title: 'Frontend Engineer',
              candidate_required_location: 'USA only',
              url: 'https://remotive.com/remote-jobs/software-dev/456',
            },
          ],
        }),
      })
    );

    const jobs = await fetchRemotiveJobs(25);
    expect(jobs).toHaveLength(2);
    expect(jobs[0]).toMatchObject({
      title: 'Full Stack Developer',
      company: 'RemoteCo',
      location: 'Remote (Worldwide)',
      source: 'remotive',
      canonicalUrl: 'https://remotive.com/remote-jobs/software-dev/123',
      description: 'Build React & Node.js apps.',
    });
    expect(jobs[1].company).toBe('Unknown Company');
    expect(jobs[1].location).toBe('USA only');
  });

  it('parses valid Jobicy response, handles empty/missing fields, and preserves URL', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          jobs: [
            {
              jobTitle: 'Node.js Developer',
              companyName: 'CloudHub',
              jobGeo: 'Anywhere',
              url: 'https://jobicy.com/jobs/999',
              jobDescription: '<div>TypeScript + Express</div>',
            },
            {
              jobTitle: '',
              url: 'https://jobicy.com/jobs/bad',
            },
          ],
        }),
      })
    );

    const jobs = await fetchJobicyJobs(20);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({
      title: 'Node.js Developer',
      company: 'CloudHub',
      location: 'Remote (Anywhere)',
      source: 'jobicy',
      canonicalUrl: 'https://jobicy.com/jobs/999',
      description: 'TypeScript + Express',
    });
  });

  it('handles empty API responses cleanly', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ jobs: [] }) })
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({}) })
    );

    expect(await fetchRemotiveJobs()).toEqual([]);
    expect(await fetchJobicyJobs()).toEqual([]);
  });

  it('throws clear errors on malformed JSON, HTTP errors, and network timeouts', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => {
            throw new SyntaxError('Unexpected token <');
          },
        })
        .mockResolvedValueOnce({ ok: false, status: 503 })
        .mockRejectedValueOnce(new DOMException('The operation timed out', 'TimeoutError'))
    );

    await expect(fetchRemotiveJobs()).rejects.toThrow(/malformed JSON/);
    await expect(fetchJobicyJobs()).rejects.toThrow(/503/);
    await expect(fetchRemotiveJobs()).rejects.toThrow(/timed out/);
  });

  it('interleaves, deduplicates across Jooble/Remotive/Jobicy, isolates errors, and caps Gemini at 40', async () => {
    const query = vi.fn().mockResolvedValueOnce({ results: [], has_more: false });
    const mockNotion = {
      databases: { query },
      pages: { create: vi.fn().mockResolvedValue({ id: 'p1' }) },
      blocks: { children: { append: vi.fn().mockResolvedValue({}) } },
    } as unknown as Client;

    const dupJobFromJooble = normalizeJob({
      title: 'Full Stack Developer',
      company: 'SharedCo Pvt Ltd',
      location: 'Remote',
      source: 'jooble',
      url: 'https://jooble.org/shared',
      description: 'React + Node',
    });
    const dupJobFromRemotive = normalizeJob({
      title: 'Full Stack Developer',
      company: 'SharedCo',
      location: 'Remote (Worldwide)',
      source: 'remotive',
      url: 'https://remotive.com/shared',
      description: 'React + Node',
    });

    const remotiveBatch = [
      dupJobFromRemotive,
      ...Array.from({ length: 25 }, (_, i) =>
        normalizeJob({
          title: `Software Engineer R${i}`,
          company: `RemCo ${i}`,
          location: 'Remote (Worldwide)',
          source: 'remotive',
          url: `https://remotive.com/r/${i}`,
          description: 'TypeScript',
        })
      ),
    ];

    const jobicyBatch = Array.from({ length: 25 }, (_, i) =>
      normalizeJob({
        title: `React Developer J${i}`,
        company: `JobCo ${i}`,
        location: 'Remote (Anywhere)',
        source: 'jobicy',
        url: `https://jobicy.com/j/${i}`,
        description: 'React',
      })
    );

    const deduped = await fetchAndDedupeJobs(
      [
        { name: 'jooble', fetch: async () => [dupJobFromJooble] },
        { name: 'remotive', fetch: async () => remotiveBatch },
        { name: 'jobicy', fetch: async () => jobicyBatch },
        {
          name: 'broken',
          fetch: async () => {
            throw new Error('Timeout');
          },
        },
      ],
      mockNotion,
      'jobs-db',
      90
    );

    expect(deduped.sourceErrors).toEqual([{ source: 'broken', error: 'Timeout' }]);
    expect(deduped.duplicatesDropped).toBe(1);
    expect(deduped.jobs).toHaveLength(51);
    // Round-robin interleaving: jooble[0], remotive[0] (dup dropped), jobicy[0], remotive[1], jobicy[1]...
    expect(deduped.jobs[0].source).toBe('jooble');
    expect(deduped.jobs[1].source).toBe('jobicy');
    expect(deduped.jobs[2].source).toBe('remotive');
    expect(deduped.jobs[3].source).toBe('jobicy');

    const geminiScored: string[] = [];
    const caller = vi.fn().mockImplementation(async (prompt: string) => {
      const marker = 'Jobs:\n';
      const batch = JSON.parse(prompt.slice(prompt.indexOf(marker) + marker.length)) as Array<{
        id: string;
      }>;
      for (const b of batch) geminiScored.push(b.id);
      return JSON.stringify(
        batch.map((b) => ({ id: b.id, score: 80, reason: 'Fit', missingSkills: [] }))
      );
    });

    const scored = await scoreAndSaveJobs(
      deduped.jobs,
      profile,
      searchConfig,
      caller,
      mockNotion,
      'jobs-db',
      {
        minScore: 70,
        batchSize: 10,
        geminiOptions: { maxRetries: 1, baseDelayMs: 1, sleep: async () => {} },
      }
    );

    expect(geminiScored).toHaveLength(40);
    expect(scored.cappedDropped).toBe(11);
  });

  it('caps Remotive at 4 requests per day across 5x/day runs and resets the next day', async () => {
    let storedStateValue = '';
    const mockStateNotion = {
      databases: {
        query: vi.fn().mockImplementation(async () => ({
          results: storedStateValue
            ? [
                {
                  object: 'page',
                  id: 'state-page-1',
                  properties: {
                    Value: {
                      type: 'rich_text',
                      rich_text: [{ plain_text: storedStateValue }],
                    },
                  },
                },
              ]
            : [],
        })),
      },
      pages: {
        create: vi.fn().mockImplementation(async (arg: { properties: { Value: { rich_text: Array<{ text: { content: string } }> } } }) => {
          storedStateValue = arg.properties.Value.rich_text[0]?.text.content ?? '';
        }),
        update: vi.fn().mockImplementation(async (arg: { properties: { Value: { rich_text: Array<{ text: { content: string } }> } } }) => {
          storedStateValue = arg.properties.Value.rich_text[0]?.text.content ?? '';
        }),
      },
    } as unknown as Client;

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        jobs: [
          {
            title: 'Full Stack Engineer',
            company_name: 'RemoteCo',
            candidate_required_location: 'Worldwide',
            url: 'https://remotive.com/remote-jobs/software-dev/full-stack-1',
            description: '<p>TypeScript</p>',
          },
        ],
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const day1 = new Date('2026-12-16T05:00:00.000Z'); // 2026-12-16 IST
    for (let i = 0; i < REMOTIVE_DAILY_CAP; i += 1) {
      const jobs = await fetchRemotiveJobsWithDailyCap({
        notion: mockStateNotion,
        stateDbId: 'state-db',
        timezone: 'Asia/Kolkata',
        now: day1,
      });
      expect(jobs).toHaveLength(1);
    }

    // 5th run on the same day must skip without calling fetch
    const fifthRun = await fetchRemotiveJobsWithDailyCap({
      notion: mockStateNotion,
      stateDbId: 'state-db',
      timezone: 'Asia/Kolkata',
      now: day1,
    });
    expect(fifthRun).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(REMOTIVE_DAILY_CAP);

    // Next day in Asia/Kolkata resets the counter
    const day2 = new Date('2026-12-17T05:00:00.000Z');
    const nextDayRun = await fetchRemotiveJobsWithDailyCap({
      notion: mockStateNotion,
      stateDbId: 'state-db',
      timezone: 'Asia/Kolkata',
      now: day2,
    });
    expect(nextDayRun).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(REMOTIVE_DAILY_CAP + 1);
  });
});
