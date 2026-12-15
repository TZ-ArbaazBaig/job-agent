import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Client } from '@notionhq/client';
import type { MasterProfile, TailorPlan } from '../src/ai/tailor.js';
import {
  buildResumeFilename,
  compileOnePageResume,
} from '../src/resume/compile.js';
import {
  escapeLatex,
  renderResumeTex,
  sanitizeUnicode,
} from '../src/resume/render.js';
import { validateTailorPlan } from '../src/resume/validate.js';
import { buildAndSendTailoredResume } from '../src/tailorRun.js';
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

function makeValidPlan(overrides: Partial<TailorPlan> = {}): TailorPlan {
  return {
    summaryId: 'sum_fullstack',
    coreSkillsOrder: ['React.js', 'TypeScript', 'Node.js'],
    learningSkills: ['Redis'],
    bullets: [
      { id: 'ladera_b1' },
      { id: 'ladera_b2' },
      { id: 'theta_b1' },
    ],
    projectIds: ['proj_interviewprep'],
    keywordsMatched: ['React.js', 'Node.js'],
    ...overrides,
  };
}

describe('resume/validate.ts anti-fabrication rules', () => {
  it('accepts a valid plan with approved Core and Learning skills', () => {
    const result = validateTailorPlan(makeValidPlan(), profile, 3, 'tailor');
    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
  });

  it('rejects unknown bullet ids, unauthorized skills, and excess learning skills', () => {
    const bad = makeValidPlan({
      coreSkillsOrder: ['React.js', 'Kubernetes'],
      learningSkills: ['Redis', 'GraphQL'],
      bullets: [{ id: 'invented_bullet' }],
    });
    const result = validateTailorPlan(bad, profile, 1, 'tailor');
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes('Unauthorized core skill'))).toBe(true);
    expect(result.errors.some((e) => e.includes('Too many learning skills'))).toBe(true);
    expect(result.errors.some((e) => e.includes('Unknown bullet id'))).toBe(true);
  });

  it('rejects reworded bullets that invent digit sequences or leak learning skills', () => {
    const bad = makeValidPlan({
      bullets: [
        {
          id: 'ladera_b1',
          text: 'Developed 15 enterprise apps with Redis and React.js',
        },
      ],
    });
    const result = validateTailorPlan(bad, profile, 3, 'tailor');
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes('digit sequence'))).toBe(true);
    expect(result.errors.some((e) => e.includes('learning skill "Redis"'))).toBe(true);
  });

  it('enforces 0 learning skills in no_learning mode', () => {
    const result = validateTailorPlan(makeValidPlan(), profile, 3, 'no_learning');
    expect(result.valid).toBe(false);
    expect(result.errors[0]).toContain('Too many learning skills');
  });
});

describe('resume/render.ts Unicode sanitization and LaTeX escaping', () => {
  it('sanitizes smart quotes, em-dashes, and emojis before escaping LaTeX', () => {
    const raw = 'Built “fast” APIs — 100% Node & React_app $50 #1 🚀';
    expect(sanitizeUnicode(raw)).toBe(
      'Built "fast" APIs -- 100% Node & React_app $50 #1'
    );
    expect(escapeLatex(raw)).toBe(
      'Built "fast" APIs -- 100\\% Node \\& React\\_app \\$50 \\#1'
    );
  });

  it('hides the Learning line when learningSkills is empty', () => {
    const withLearning = renderResumeTex(template, profile, makeValidPlan());
    expect(withLearning).toContain('Currently learning / Familiar with:');
    expect(withLearning).toContain('Redis');

    const withoutLearning = renderResumeTex(
      template,
      profile,
      makeValidPlan({ learningSkills: [] })
    );
    expect(withoutLearning).not.toContain('Currently learning / Familiar with:');
  });
});

describe('resume/compile.ts 1-page overflow and filename', () => {
  it('formats Arbaaz_<Company>_<YYYY-MM-DD>.pdf', () => {
    const name = buildResumeFilename(
      'Acme Tech Pvt. Ltd.',
      new Date('2026-12-15T00:00:00Z')
    );
    expect(name).toBe('Arbaaz_Acme_Tech_Pvt_Ltd_2026-12-15.pdf');
  });

  it('drops lowest-priority bullet when compiled PDF exceeds 1 page', async () => {
    const twoPagePdf = Buffer.from('/Type /Page /Type /Page');
    const onePagePdf = Buffer.from('/Type /Page');
    const compiler = vi
      .fn()
      .mockResolvedValueOnce(twoPagePdf)
      .mockResolvedValueOnce(onePagePdf);

    const res = await compileOnePageResume(
      template,
      profile,
      makeValidPlan(),
      'out',
      'test.pdf',
      compiler
    );

    expect(compiler).toHaveBeenCalledTimes(2);
    expect(res.pages).toBe(1);
    expect(res.finalPlan.bullets).toHaveLength(2);
  });
});

describe('tailorRun fallback and no_learning mode', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('falls back to master resume without learning skills when AI output is broken', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          result: { message_id: 1, document: { file_id: 'tg_pdf_1' } },
        }),
      })
    );

    const update = vi.fn().mockResolvedValue({});
    const mockNotion = { pages: { update } } as unknown as Client;

    const job: Job = {
      id: 'x'.repeat(40),
      shortId: 'x'.repeat(12),
      canonicalUrl: 'https://example.com/1',
      title: 'Full Stack Developer',
      company: 'Acme',
      location: 'Chennai',
      source: 'adzuna',
      url: 'https://example.com/1',
      description: 'React + Node.js role',
      recruiterEmail: 'hr@acme.test',
      score: 90,
      scoreReason: 'Great fit',
      status: 'New',
      sendAttemptedAt: null,
      learningUsed: [],
      resumeFileId: null,
      resumeFileName: null,
      emailSubject: null,
      emailBody: null,
      notionPageId: 'page-1',
    };

    const brokenGemini = vi.fn().mockResolvedValue('{"bad":"json"}');
    const onePageCompiler = vi.fn().mockResolvedValue(Buffer.from('/Type /Page'));

    const updated = await buildAndSendTailoredResume(
      job,
      'React + Node.js role',
      'tailor',
      {
        notion: mockNotion,
        jobsDbId: 'jobs-db',
        telegramToken: 'tok',
        telegramChatId: '123',
        geminiCaller: brokenGemini,
        profile,
        template,
        maxLearningSkills: 3,
        compiler: onePageCompiler,
        geminiOptions: { maxRetries: 1, baseDelayMs: 1, sleep: async () => {} },
      }
    );

    expect(updated.resumeFileId).toBe('tg_pdf_1');
    expect(updated.learningUsed).toEqual([]);
    expect(updated.status).toBe('Notified');
    expect(update).toHaveBeenCalledTimes(1);
  });
});
