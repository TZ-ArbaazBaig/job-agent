import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { Client } from '@notionhq/client';
import { z } from 'zod';
import { generateJsonWithRetry } from '../src/ai/gemini.js';
import {
  type CompactProfile,
  preFilterJob,
  scoreAndSaveJobs,
} from '../src/ai/score.js';
import type { SearchConfig } from '../src/sources/adzuna.js';
import { normalizeJob } from '../src/sources/normalize.js';

const searchConfig: SearchConfig = {
  keywords: ['Flutter', 'React', 'Node.js'],
  locations: ['Chennai', 'Dubai', 'Remote'],
  adzunaCountries: ['in'],
  excludedTitleWords: ['intern', 'sales', 'unpaid'],
  scamPhrases: ['registration fee', 'whatsapp only'],
  freeEmailDomains: ['gmail.com', 'yahoo.com'],
  maxJobsPerRun: 10,
};

const profile: CompactProfile = {
  name: 'Arbaaz',
  location: 'Chennai',
  coreSkills: ['Flutter', 'React.js', 'Node.js', 'TypeScript', 'MongoDB'],
  learningSkills: ['Docker', 'Redis'],
  summary: 'Full stack & Flutter developer.',
};

describe('preFilterJob', () => {
  it('rejects excluded title words, scam phrases, free-mail, and wrong locations', () => {
    const intern = normalizeJob({
      title: 'Flutter Intern',
      company: 'TestCo',
      location: 'Chennai',
      source: 'adzuna',
      url: 'https://example.com/1',
    });
    expect(preFilterJob(intern, searchConfig).pass).toBe(false);

    const scam = normalizeJob({
      title: 'React Developer',
      company: 'FakeCo',
      location: 'Chennai',
      source: 'jooble',
      url: 'https://example.com/2',
      description: 'Pay registration fee to apply.',
    });
    expect(preFilterJob(scam, searchConfig).pass).toBe(false);

    const freeMail = normalizeJob({
      title: 'Node.js Developer',
      company: 'RealCo',
      location: 'Remote',
      source: 'adzuna',
      url: 'https://example.com/3',
      recruiterEmail: 'hr.realco@gmail.com',
    });
    expect(preFilterJob(freeMail, searchConfig).pass).toBe(false);

    const wrongLoc = normalizeJob({
      title: 'Full Stack Developer',
      company: 'BerlinTech',
      location: 'Berlin, Germany',
      source: 'adzuna',
      url: 'https://example.com/4',
    });
    expect(preFilterJob(wrongLoc, searchConfig).pass).toBe(false);
  });

  it('passes valid matching jobs', () => {
    const valid = normalizeJob({
      title: 'Full Stack Developer',
      company: 'GoodTech',
      location: 'Chennai',
      source: 'linkedin',
      url: 'https://linkedin.com/jobs/view/1',
      description: null,
    });
    expect(preFilterJob(valid, searchConfig)).toEqual({ pass: true });
  });

  it('applies data/search_config.json excludedTitleWords case-insensitively without blocking target roles', () => {
    const repoSearchConfig = JSON.parse(
      fs.readFileSync(
        path.resolve(process.cwd(), 'data/search_config.json'),
        'utf8'
      )
    ) as SearchConfig;

    for (const excluded of [
      'LEAD Developer',
      'Principal Engineer',
      'Staff Software Engineer',
      'Cloud Architect',
    ]) {
      const job = normalizeJob({
        title: excluded,
        company: 'Acme',
        location: 'Remote',
        source: 'jooble',
        url: 'https://example.com/excluded',
      });
      expect(preFilterJob(job, repoSearchConfig).pass).toBe(false);
    }

    for (const allowed of [
      'Software Engineer',
      'Full Stack Developer',
      'React Developer',
      'Node.js Developer',
      'Flutter Developer',
      'Java Backend Developer',
    ]) {
      const job = normalizeJob({
        title: allowed,
        company: 'Acme',
        location: 'Chennai',
        source: 'jooble',
        url: 'https://example.com/allowed',
      });
      expect(preFilterJob(job, repoSearchConfig)).toEqual({ pass: true });
    }
  });
});

describe('Gemini wrapper generateJsonWithRetry', () => {
  it('retries on 429 with jitter and parses fenced JSON', async () => {
    const caller = vi
      .fn()
      .mockRejectedValueOnce(new Error('429 Too Many Requests'))
      .mockResolvedValueOnce('```json\n{"ok":true}\n```');
    const sleepCalls: number[] = [];

    const result = await generateJsonWithRetry(
      caller,
      'test',
      z.object({ ok: z.boolean() }),
      {
        maxRetries: 2,
        baseDelayMs: 100,
        random: () => 0.5,
        sleep: async (ms) => {
          sleepCalls.push(ms);
        },
      }
    );

    expect(result).toEqual({ ok: true });
    expect(caller).toHaveBeenCalledTimes(2);
    expect(sleepCalls).toEqual([350]); // 100 * 2^0 + floor(0.5 * 500)
  });
});

describe('scoreAndSaveJobs', () => {
  it('scores 10 sample jobs, enforces per-run cap, marks title-only, and saves to Notion', async () => {
    const jobs = Array.from({ length: 12 }, (_, idx) =>
      normalizeJob({
        title: `Full Stack Engineer ${idx + 1}`,
        company: `Company ${idx + 1}`,
        location: 'Chennai',
        source: idx % 2 === 0 ? 'adzuna' : 'linkedin',
        url: `https://example.com/job/${idx + 1}`,
        description: idx % 2 === 0 ? 'React, Node.js, TypeScript' : null,
      })
    );

    const create = vi.fn().mockImplementation(async () => ({ id: 'page-id' }));
    const append = vi.fn().mockResolvedValue({});
    const mockNotion = {
      pages: { create },
      blocks: { children: { append } },
    } as unknown as Client;

    const caller = vi.fn().mockImplementation(async (prompt: string) => {
      const marker = 'Jobs:\n';
      const jsonPart = prompt.slice(prompt.indexOf(marker) + marker.length);
      const batch = JSON.parse(jsonPart) as Array<{ id: string }>;
      return JSON.stringify(
        batch.map((item, i) => ({
          id: item.id,
          score: i === 0 ? 85 : 55,
          reason: i === 0 ? 'Strong stack match' : 'Low overlap',
          missingSkills: [],
        }))
      );
    });

    const summary = await scoreAndSaveJobs(
      jobs,
      profile,
      searchConfig,
      caller,
      mockNotion,
      'jobs-db',
      {
        minScore: 70,
        batchSize: 5,
        geminiOptions: { maxRetries: 1, baseDelayMs: 1, sleep: async () => {} },
      }
    );

    // Cap is 10 out of 12
    expect(summary.cappedDropped).toBe(2);
    expect(summary.passed).toHaveLength(2);
    expect(summary.skipped).toHaveLength(8);
    expect(summary.failedBatches).toBe(0);
    expect(create).toHaveBeenCalledTimes(10);

    const titleOnlyJob = summary.skipped.find((j) => j.description === null);
    expect(titleOnlyJob?.scoreReason).toContain('title-only score');
  });

  it('safely skips a batch if Gemini returns invalid JSON after retries', async () => {
    const jobs = [
      normalizeJob({
        title: 'Flutter Engineer',
        company: 'AppCo',
        location: 'Remote',
        source: 'adzuna',
        url: 'https://example.com/flutter',
        description: 'Flutter + Dart',
      }),
    ];

    const create = vi.fn();
    const mockNotion = { pages: { create } } as unknown as Client;
    const caller = vi.fn().mockResolvedValue('not valid json');

    const summary = await scoreAndSaveJobs(
      jobs,
      profile,
      searchConfig,
      caller,
      mockNotion,
      'jobs-db',
      {
        minScore: 70,
        batchSize: 5,
        geminiOptions: { maxRetries: 1, baseDelayMs: 1, sleep: async () => {} },
      }
    );

    expect(summary.failedBatches).toBe(1);
    expect(summary.passed).toHaveLength(0);
    expect(create).not.toHaveBeenCalled();
  });

  it('filters out 31 irrelevant jobs before capping so all 40 valid jobs reach Gemini, and caps >40 valid jobs at 40', async () => {
    const repoSearchConfig = JSON.parse(
      fs.readFileSync(
        path.resolve(process.cwd(), 'data/search_config.json'),
        'utf8'
      )
    ) as SearchConfig;

    const irrelevantJobs = [
      ...Array.from({ length: 27 }, (_, i) =>
        normalizeJob({
          title: 'Full Stack Developer',
          company: `USCo ${i}`,
          location: 'New York, NY',
          source: 'jooble',
          url: `https://example.com/us/${i}`,
          description: 'React + Node',
        })
      ),
      ...['Lead Developer', 'Principal Engineer', 'Staff Engineer', 'Solutions Architect'].map(
        (title, i) =>
          normalizeJob({
            title,
            company: `SeniorCo ${i}`,
            location: 'Remote',
            source: 'jooble',
            url: `https://example.com/sr/${i}`,
            description: 'React + Node',
          })
      ),
    ];

    const validLocations = ['Chennai', 'Dubai', 'Remote'];
    const validJobs = Array.from({ length: 45 }, (_, i) =>
      normalizeJob({
        title: `Software Engineer ${i + 1}`,
        company: `ValidCo ${i + 1}`,
        location: validLocations[i % validLocations.length],
        source: 'jooble',
        url: `https://example.com/valid/${i + 1}`,
        description: 'React, TypeScript, Node.js',
      })
    );

    const create = vi.fn().mockImplementation(async () => ({ id: 'page-id' }));
    const append = vi.fn().mockResolvedValue({});
    const mockNotion = {
      pages: { create },
      blocks: { children: { append } },
    } as unknown as Client;

    const scoredIds: string[] = [];
    const caller = vi.fn().mockImplementation(async (prompt: string) => {
      const marker = 'Jobs:\n';
      const jsonPart = prompt.slice(prompt.indexOf(marker) + marker.length);
      const batch = JSON.parse(jsonPart) as Array<{ id: string }>;
      for (const item of batch) scoredIds.push(item.id);
      return JSON.stringify(
        batch.map((item) => ({
          id: item.id,
          score: 80,
          reason: 'Good match',
          missingSkills: [],
        }))
      );
    });

    const summary = await scoreAndSaveJobs(
      [...irrelevantJobs, ...validJobs],
      profile,
      repoSearchConfig,
      caller,
      mockNotion,
      'jobs-db',
      {
        minScore: 70,
        batchSize: 10,
        geminiOptions: { maxRetries: 1, baseDelayMs: 1, sleep: async () => {} },
      }
    );

    expect(scoredIds).toHaveLength(40);
    expect(summary.passed).toHaveLength(40);
    expect(summary.cappedDropped).toBe(5);
    expect(summary.skipped).toHaveLength(31);
    expect(create).toHaveBeenCalledTimes(40);
  });
});
