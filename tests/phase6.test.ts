import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Client } from '@notionhq/client';
import {
  countWords,
  generateEmailDraft,
  hasLeftoverPlaceholders,
} from '../src/ai/emailDraft.js';
import type { MasterProfile } from '../src/ai/tailor.js';
import { notifyScoredJobs } from '../src/jobs/pipeline.js';
import type { Job } from '../src/types.js';

const profile = JSON.parse(
  fs.readFileSync(
    path.resolve(process.cwd(), 'data/master_profile.json'),
    'utf8'
  )
) as MasterProfile;

const template = fs.readFileSync(
  path.resolve(process.cwd(), 'data/resume_template.tex'),
  'utf8'
);

function makeJob(overrides: Partial<Job> = {}): Job {
  return {
    id: 'z'.repeat(40),
    shortId: 'z'.repeat(12),
    canonicalUrl: 'https://example.com/job/1',
    title: 'Full Stack Engineer',
    company: 'Acme Labs',
    location: 'Chennai',
    source: 'adzuna',
    url: 'https://example.com/job/1',
    description: null,
    recruiterEmail: 'hr@acmelabs.test',
    score: 85,
    scoreReason: 'Strong React + Node.js fit',
    status: 'New',
    sendAttemptedAt: null,
    learningUsed: [],
    resumeFileId: null,
    resumeFileName: null,
    emailSubject: null,
    emailBody: null,
    notionPageId: 'page-1',
    ...overrides,
  };
}

describe('ai/emailDraft.ts', () => {
  it('generates a clean email draft under 150 words with no placeholders', async () => {
    const caller = vi.fn().mockResolvedValue(
      JSON.stringify({
        subject: 'Application for Full Stack Engineer - Arbaaz Baig A',
        body: 'Hi Team, I am applying for the Full Stack Engineer role at Acme Labs. I have strong experience in React.js and Node.js. My tailored resume is attached.',
      })
    );

    const draft = await generateEmailDraft(caller, makeJob(), profile, {
      maxRetries: 1,
      baseDelayMs: 1,
      sleep: async () => {},
    });

    expect(countWords(draft.body)).toBeLessThanOrEqual(150);
    expect(hasLeftoverPlaceholders(draft.body)).toBe(false);
    expect(draft.subject).toContain('Full Stack Engineer');
  });

  it('falls back when Gemini returns leftover placeholders', async () => {
    const caller = vi.fn().mockResolvedValue(
      JSON.stringify({
        subject: 'Application for [Role]',
        body: 'Hi {{Company}}, please find my resume.',
      })
    );

    const draft = await generateEmailDraft(caller, makeJob(), profile, {
      maxRetries: 1,
      baseDelayMs: 1,
      sleep: async () => {},
    });

    expect(hasLeftoverPlaceholders(draft.subject)).toBe(false);
    expect(hasLeftoverPlaceholders(draft.body)).toBe(false);
    expect(draft.body).toContain('Acme Labs');
  });
});

describe('pipeline notifyScoredJobs', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('tailors jobs with JD up to MAX_TAILOR_PER_RUN and sends Tailor-only cards for others', async () => {
    const fetchMock = vi.fn().mockImplementation(async (url: string) => {
      if (url.endsWith('/sendDocument')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            result: { message_id: 1, document: { file_id: 'pdf_file_id' } },
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, result: { message_id: 2 } }),
      };
    });
    vi.stubGlobal('fetch', fetchMock);

    const update = vi.fn().mockResolvedValue({});
    const mockNotion = { pages: { update } } as unknown as Client;

    const geminiCaller = vi.fn().mockImplementation(async (prompt: string) => {
      if (prompt.includes('Return strict JSON: {"subject"')) {
        return JSON.stringify({
          subject: 'Application for Full Stack Engineer',
          body: 'Hi Team, applying with React.js and Node.js experience. Resume attached.',
        });
      }
      return JSON.stringify({
        summaryId: 'sum_fullstack',
        coreSkillsOrder: ['React.js', 'Node.js'],
        learningSkills: [],
        bullets: [{ id: 'ladera_b1' }],
        projectIds: ['proj_interviewprep'],
        keywordsMatched: ['React.js'],
      });
    });

    const jobs: Job[] = [
      makeJob({ shortId: 'job1', description: 'React.js + Node.js JD' }),
      makeJob({ shortId: 'job2', description: 'Second JD beyond cap' }),
      makeJob({ shortId: 'job3', description: null }),
    ];

    const result = await notifyScoredJobs(jobs, {
      notion: mockNotion,
      jobsDbId: 'jobs-db',
      telegramToken: 'tok',
      telegramChatId: '123',
      geminiCaller,
      profile,
      template,
      maxLearningSkills: 3,
      maxTailorPerRun: 1,
      minScore: 70,
      compiler: vi.fn().mockResolvedValue(Buffer.from('/Type /Page')),
      geminiOptions: { maxRetries: 1, baseDelayMs: 1, sleep: async () => {} },
    });

    expect(result).toEqual({
      notified: 3,
      tailored: 1,
      tailorOnly: 2,
      failed: 0,
    });
    expect(update).toHaveBeenCalledTimes(3);
  });
});
