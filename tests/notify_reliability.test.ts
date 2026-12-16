import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Client } from '@notionhq/client';
import { z } from 'zod';
import { generateJsonWithRetry, isRetryableError } from '../src/ai/gemini.js';
import type { MasterProfile } from '../src/ai/tailor.js';
import { runScheduledPipeline } from '../src/index.js';
import { notifyScoredJobs } from '../src/jobs/pipeline.js';
import { buildAndSendTailoredResume } from '../src/tailorRun.js';
import { callTelegram, sendDocument, sendMessage } from '../src/telegram/bot.js';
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

function makeJob(idChar: string, overrides: Partial<Job> = {}): Job {
  return {
    id: idChar.repeat(40),
    shortId: idChar.repeat(12),
    canonicalUrl: `https://example.com/job/${idChar}`,
    title: 'Full Stack Developer',
    company: `Company-${idChar}`,
    location: 'Chennai',
    source: 'jooble',
    url: `https://example.com/job/${idChar}`,
    description: 'React, TypeScript, and Node.js full stack engineer role.',
    recruiterEmail: null,
    score: 85,
    scoreReason: 'Strong React + Node fit',
    status: 'New',
    sendAttemptedAt: null,
    learningUsed: [],
    resumeFileId: null,
    resumeFileName: null,
    emailSubject: null,
    emailBody: null,
    notionPageId: `page-${idChar}`,
    ...overrides,
  };
}

describe('Gemini retryability for fetch transport errors', () => {
  it('retries TypeError("fetch failed") and detects nested cause.code = ECONNRESET', async () => {
    const fetchErr = new TypeError('fetch failed');
    expect(isRetryableError(fetchErr)).toBe(true);

    const nestedErr = new TypeError('fetch failed', {
      cause: { code: 'ECONNRESET' },
    });
    expect(isRetryableError(nestedErr)).toBe(true);

    const caller = vi
      .fn()
      .mockRejectedValueOnce(nestedErr)
      .mockResolvedValueOnce(JSON.stringify({ ok: true }));

    const result = await generateJsonWithRetry(
      caller,
      'prompt',
      z.object({ ok: z.boolean() }),
      { maxRetries: 2, baseDelayMs: 1, sleep: async () => {}, random: () => 0 }
    );

    expect(result).toEqual({ ok: true });
    expect(caller).toHaveBeenCalledTimes(2);
  });
});

describe('Telegram callTelegram reliability and token safety', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('retries transient transport errors and HTTP 503/429 without exposing bot token', async () => {
    const token = '9999999:AAFakeSecretTelegramToken123';
    const sleeps: number[] = [];

    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(
        new TypeError(`fetch failed for https://api.telegram.org/bot${token}/sendMessage`)
      )
      .mockResolvedValueOnce({
        ok: false,
        status: 503,
        headers: new Headers(),
        json: async () => ({ ok: false, error_code: 503, description: 'Service Unavailable' }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({ ok: true, result: { message_id: 42 } }),
      });
    vi.stubGlobal('fetch', fetchMock);

    const res = await callTelegram<{ message_id: number }>(
      token,
      'sendMessage',
      { method: 'POST', body: '{}' },
      {
        maxRetries: 2,
        baseDelayMs: 10,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      }
    );

    expect(res).toEqual({ message_id: 42 });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(sleeps).toEqual([10, 20]);

    // Permanent 4xx (400) must NOT retry, and transport error must redact token
    const badReqMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 400,
      headers: new Headers(),
      json: async () => ({
        ok: false,
        error_code: 400,
        description: `Bad Request bot${token}`,
      }),
    });
    vi.stubGlobal('fetch', badReqMock);

    await expect(
      callTelegram(token, 'sendMessage', { method: 'POST', body: '{}' }, { maxRetries: 2, baseDelayMs: 1, sleep: async () => {} })
    ).rejects.toThrow(/Telegram sendMessage failed \(400\)/);
    expect(badReqMock).toHaveBeenCalledTimes(1);

    // Ensure token is never exposed in thrown transport errors
    vi.stubGlobal(
      'fetch',
      vi.fn().mockRejectedValue(
        new TypeError(`fetch failed https://api.telegram.org/bot${token}/sendDocument`)
      )
    );
    try {
      await callTelegram(
        token,
        'sendDocument',
        { method: 'POST', body: '{}' },
        { maxRetries: 0, sleep: async () => {} }
      );
      expect.unreachable('Expected callTelegram to throw');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      expect(msg).toContain('Telegram sendDocument transport error');
      expect(msg).toContain('[REDACTED]');
      expect(msg).not.toContain(token);
    }
  });

  it('respects Retry-After on HTTP 429', async () => {
    const sleeps: number[] = [];
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 429,
        headers: new Headers({ 'retry-after': '2' }),
        json: async () => ({ ok: false, error_code: 429, description: 'Too Many Requests' }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({ ok: true, result: { message_id: 7 } }),
      });
    vi.stubGlobal('fetch', fetchMock);

    const res = await callTelegram<{ message_id: number }>(
      'tok',
      'sendMessage',
      { method: 'POST', body: '{}' },
      {
        maxRetries: 1,
        maxDelayMs: 15_000,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      }
    );

    expect(res.message_id).toBe(7);
    expect(sleeps).toEqual([2000]);
  });

  it('does not retry ambiguous transport errors on sendMessage or sendDocument', async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValue(new TypeError('fetch failed'));
    vi.stubGlobal('fetch', fetchMock);

    await expect(sendMessage('tok', 'chat', 'hello')).rejects.toThrow(
      /Telegram sendMessage transport error/
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fetchMock.mockClear();

    await expect(
      sendDocument('tok', 'chat', Buffer.from('%PDF'), 'resume.pdf')
    ).rejects.toThrow(/Telegram sendDocument transport error/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('Per-job failure isolation, partial recovery, and operation context', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('isolates per-job failures, keeps accurate counters, and skips already Notified jobs', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const update = vi.fn().mockResolvedValue({});
    const mockNotion = { pages: { update } } as unknown as Client;

    let cardCount = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
        if (url.endsWith('/sendDocument')) {
          return {
            ok: true,
            status: 200,
            headers: new Headers(),
            json: async () => ({ ok: true, result: { message_id: 1, document: { file_id: 'file-1' } } }),
          };
        }
        const body = typeof init?.body === 'string' ? init.body : '';
        // Fail sendMessage specifically for job 'b'
        if (body.includes('Company-b')) {
          return {
            ok: false,
            status: 400,
            headers: new Headers(),
            json: async () => ({ ok: false, error_code: 400, description: 'Bad card' }),
          };
        }
        cardCount += 1;
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({ ok: true, result: { message_id: 100 + cardCount } }),
        };
      })
    );

    const caller = vi.fn().mockResolvedValue(
      JSON.stringify({
        summaryId: profile.summaries[0].id,
        coreSkillsOrder: ['React.js', 'TypeScript', 'Node.js'],
        learningSkills: [],
        bullets: [{ id: profile.experience[0].bullets[0].id }],
        projectIds: [profile.projects[0].id],
        keywordsMatched: ['React.js'],
      })
    );

    const jobs = [
      makeJob('a', { status: 'Notified' }), // already Notified -> skipped
      makeJob('b', { description: null }), // fails on sendMessage (400)
      makeJob('c'), // tailored -> succeeds
      makeJob('d', { description: null }), // tailorOnly -> succeeds
    ];

    const res = await notifyScoredJobs(jobs, {
      notion: mockNotion,
      jobsDbId: 'jobs-db',
      telegramToken: 'tok',
      telegramChatId: 'chat',
      geminiCaller: caller,
      profile,
      template,
      maxLearningSkills: 3,
      maxTailorPerRun: 8,
      minScore: 70,
      compiler: vi.fn().mockResolvedValue(Buffer.from('/Type /Page')),
      geminiOptions: { maxRetries: 0, sleep: async () => {} },
    });

    expect(res).toEqual({
      notified: 2,
      tailored: 1,
      tailorOnly: 1,
      failed: 1,
    });
  });

  it('recovers partially completed jobs without duplicating PDF upload and wraps errors with stage + shortId', async () => {
    const update = vi.fn().mockResolvedValue({});
    const mockNotion = { pages: { update } } as unknown as Client;

    const sendDocCalls: string[] = [];
    const sendMsgCalls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (url: string) => {
        if (url.endsWith('/sendDocument')) {
          sendDocCalls.push(url);
          return {
            ok: true,
            status: 200,
            headers: new Headers(),
            json: async () => ({ ok: true, result: { message_id: 1, document: { file_id: 'new-file' } } }),
          };
        }
        sendMsgCalls.push(url);
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({ ok: true, result: { message_id: 2 } }),
        };
      })
    );

    const partialJob = makeJob('r', {
      resumeFileId: 'existing-tg-file-id',
      resumeFileName: 'Arbaaz_Company-r.pdf',
      emailSubject: 'Existing Subject',
      emailBody: 'Existing Body',
    });

    const compiler = vi.fn();
    const recovered = await buildAndSendTailoredResume(
      partialJob,
      partialJob.description!,
      'tailor',
      {
        notion: mockNotion,
        jobsDbId: 'jobs-db',
        telegramToken: 'tok',
        telegramChatId: 'chat',
        geminiCaller: vi.fn(),
        profile,
        template,
        maxLearningSkills: 3,
        compiler,
      }
    );

    expect(compiler).not.toHaveBeenCalled();
    expect(sendDocCalls).toHaveLength(0);
    expect(sendMsgCalls).toHaveLength(1);
    expect(recovered.status).toBe('Notified');
    expect(recovered.resumeFileId).toBe('existing-tg-file-id');

    // Recover when resumeFileId exists but resumeFileName is missing (no duplicate PDF upload)
    sendMsgCalls.length = 0;
    const missingNameJob = makeJob('m', {
      resumeFileId: 'existing-tg-file-id-2',
      resumeFileName: null,
      emailSubject: 'Subject',
      emailBody: 'Body',
    });
    const recoveredMissingName = await buildAndSendTailoredResume(
      missingNameJob,
      missingNameJob.description!,
      'tailor',
      {
        notion: mockNotion,
        jobsDbId: 'jobs-db',
        telegramToken: 'tok',
        telegramChatId: 'chat',
        geminiCaller: vi.fn(),
        profile,
        template,
        maxLearningSkills: 3,
        compiler,
      }
    );
    expect(compiler).not.toHaveBeenCalled();
    expect(sendDocCalls).toHaveLength(0);
    expect(sendMsgCalls).toHaveLength(1);
    expect(recoveredMissingName.resumeFileId).toBe('existing-tg-file-id-2');
    expect(recoveredMissingName.resumeFileName).toMatch(/^Arbaaz_Company_m_\d{4}-\d{2}-\d{2}\.pdf$/);

    // Verify operation-specific error includes stage + shortId
    await expect(
      buildAndSendTailoredResume(makeJob('x'), 'JD text', 'tailor', {
        notion: mockNotion,
        jobsDbId: 'jobs-db',
        telegramToken: 'tok',
        telegramChatId: 'chat',
        geminiCaller: vi.fn().mockResolvedValue(
          JSON.stringify({
            summaryId: profile.summaries[0].id,
            coreSkillsOrder: ['React.js'],
            learningSkills: [],
            bullets: [{ id: profile.experience[0].bullets[0].id }],
            projectIds: [],
            keywordsMatched: [],
          })
        ),
        profile,
        template,
        maxLearningSkills: 3,
        compiler: vi.fn().mockRejectedValue(new Error('tectonic crash')),
        geminiOptions: { maxRetries: 0, sleep: async () => {} },
      })
    ).rejects.toThrow(/\[tailorRun\] compileOnePageResume failed for xxxxxxxxxxxx: tectonic crash/);
  });

  it('reports partial notification failures in runScheduledPipeline while keeping subsequent steps running', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const notifyError = vi.fn().mockResolvedValue(undefined);
    const repliesStep = vi.fn().mockResolvedValue({ replies: 0, noResponse: 0, followUps: 0 });
    const summaryStep = vi.fn().mockResolvedValue(true);

    const res = await runScheduledPipeline({
      notion: {} as Client,
      jobsDbId: 'j',
      stateDbId: 's',
      telegramToken: 't',
      telegramChatId: 'c',
      gmailAuth: { clientId: 'a', clientSecret: 'b', refreshToken: 'c' },
      geminiCaller: vi.fn(),
      profile,
      template,
      searchConfig: {
        keywords: [],
        locations: [],
        adzunaCountries: [],
        excludedTitleWords: [],
        scamPhrases: [],
        freeEmailDomains: [],
        maxJobsPerRun: 40,
      },
      sources: [],
      minScore: 70,
      maxLearningSkills: 3,
      maxTailorPerRun: 8,
      dedupeWindowDays: 90,
      timezone: 'Asia/Kolkata',
      reconcileStep: async () => ({ promoted: 0, reset: 0 }),
      fetchStep: async () => ({ jobs: [], sourceErrors: [], duplicatesDropped: 0 }),
      scoreStep: async () => ({ passed: [], skipped: [], failedBatches: 0, cappedDropped: 0 }),
      notifyStep: async () => ({ notified: 3, tailored: 3, tailorOnly: 0, failed: 1 }),
      repliesStep,
      summaryStep,
      notifyError,
    });

    expect(res.failedSteps).toEqual(['notify']);
    expect(notifyError).toHaveBeenCalledWith(
      'notify',
      expect.stringContaining('1 job notification(s) failed (succeeded=3)')
    );
    expect(repliesStep).toHaveBeenCalledTimes(1);
    expect(summaryStep).toHaveBeenCalledTimes(1);
  });
});
