import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Client } from '@notionhq/client';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import webhookHandler from '../api/telegram.js';
import { loadConfig } from '../src/config.js';
import { acquireLock } from '../src/locks/redisLock.js';
import { buildRawMimeEmail } from '../src/mail/send.js';
import {
  handleTelegramUpdate,
  type HandlerDeps,
  type TelegramUpdate,
} from '../src/telegram/handlers.js';
import type { Job } from '../src/types.js';

function makeJob(overrides: Partial<Job> = {}): Job {
  return {
    id: 'k'.repeat(40),
    shortId: 'k'.repeat(12),
    canonicalUrl: 'https://example.com/job/1',
    title: 'Full Stack Developer',
    company: 'Acme',
    location: 'Chennai',
    source: 'adzuna',
    url: 'https://example.com/job/1',
    description: 'React + Node.js JD',
    recruiterEmail: 'hr@acme.test',
    score: 88,
    scoreReason: 'Strong fit',
    status: 'Notified',
    sendAttemptedAt: null,
    learningUsed: [],
    resumeFileId: 'tg_pdf_123',
    resumeFileName: 'Arbaaz_Acme_2026-12-15.pdf',
    emailSubject: 'Application for Full Stack Developer',
    emailBody: 'Hi team, resume attached.',
    notionPageId: 'page-1',
    ...overrides,
  };
}

function makeNotionMock(job: Job | null, waitingJd = '') {
  const update = vi.fn().mockResolvedValue({});
  const create = vi.fn().mockResolvedValue({ id: 'state-row' });
  const append = vi.fn().mockResolvedValue({});
  const query = vi.fn().mockImplementation(async (args: { database_id: string; filter?: { property?: string } }) => {
    if (args.database_id === 'state-db') {
      const prop = args.filter?.property;
      if (prop === 'Key') {
        // Return waiting_jd or sends_today
        return {
          results: waitingJd
            ? [
                {
                  object: 'page',
                  id: 'state-1',
                  properties: {
                    Value: {
                      type: 'rich_text',
                      rich_text: [{ plain_text: waitingJd }],
                    },
                  },
                },
              ]
            : [],
        };
      }
      return { results: [] };
    }

    if (!job) return { results: [] };
    return {
      results: [
        {
          object: 'page',
          id: job.notionPageId ?? 'page-1',
          properties: {
            'Job Title': { type: 'title', title: [{ plain_text: job.title }] },
            Company: { type: 'rich_text', rich_text: [{ plain_text: job.company }] },
            Location: { type: 'rich_text', rich_text: [{ plain_text: job.location }] },
            Source: { type: 'select', select: { name: job.source } },
            Link: { type: 'url', url: job.canonicalUrl },
            'Match Score': { type: 'number', number: job.score },
            'Score Reason': { type: 'rich_text', rich_text: [{ plain_text: job.scoreReason ?? '' }] },
            Status: { type: 'select', select: { name: job.status } },
            'Applied Date': { type: 'date', date: null },
            'Follow-up Date': { type: 'date', date: null },
            'Send Attempted At': { type: 'date', date: job.sendAttemptedAt ? { start: job.sendAttemptedAt } : null },
            'Recruiter Email': { type: 'email', email: job.recruiterEmail },
            'Resume File Name': { type: 'rich_text', rich_text: job.resumeFileName ? [{ plain_text: job.resumeFileName }] : [] },
            'Resume File ID': { type: 'rich_text', rich_text: job.resumeFileId ? [{ plain_text: job.resumeFileId }] : [] },
            'Learning Skills Used': { type: 'rich_text', rich_text: [] },
            'Email Subject': { type: 'rich_text', rich_text: job.emailSubject ? [{ plain_text: job.emailSubject }] : [] },
            'Email Body': { type: 'rich_text', rich_text: job.emailBody ? [{ plain_text: job.emailBody }] : [] },
            'Job ID': { type: 'rich_text', rich_text: [{ plain_text: job.id }] },
            'Short ID': { type: 'rich_text', rich_text: [{ plain_text: job.shortId }] },
            Notes: { type: 'rich_text', rich_text: [] },
          },
        },
      ],
    };
  });

  return {
    client: {
      databases: { query },
      pages: { update, create },
      blocks: { children: { append } },
    } as unknown as Client,
    update,
    create,
    append,
  };
}

function makeDeps(
  notion: Client,
  overrides: Partial<HandlerDeps> = {}
): HandlerDeps {
  return {
    notion,
    jobsDbId: 'jobs-db',
    stateDbId: 'state-db',
    telegramToken: 'tg-tok',
    telegramChatId: '8474045449',
    googleClientId: 'gcid',
    googleClientSecret: 'gcsec',
    googleRefreshToken: 'grtok',
    githubDispatchToken: 'ghpat',
    githubRepo: 'owner/job-agent',
    dailySendCap: 15,
    dryRun: false,
    ...overrides,
  };
}

describe('locks/redisLock.ts & mail/send.ts', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('acquires atomic Upstash lock once and rejects duplicate lock', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce({ ok: true, json: async () => ({ result: 'OK' }) })
        .mockResolvedValueOnce({ ok: true, json: async () => ({ result: null }) })
    );

    const first = await acquireLock('tg:update:1', 300, {
      url: 'https://redis.upstash.io',
      token: 'tok',
    });
    const second = await acquireLock('tg:update:1', 300, {
      url: 'https://redis.upstash.io',
      token: 'tok',
    });

    expect(first).toBe(true);
    expect(second).toBe(false);
  });

  it('includes X-Job-Agent-Id header in raw MIME email', () => {
    const raw = buildRawMimeEmail({
      to: 'hr@acme.test',
      subject: 'Hello',
      body: 'Body text',
      attachmentBuffer: Buffer.from('pdf-bytes'),
      attachmentName: 'resume.pdf',
      jobAgentId: 'abc123def456',
    });

    const decoded = Buffer.from(raw, 'base64url').toString('utf8');
    expect(decoded).toContain('X-Job-Agent-Id: abc123def456');
    expect(decoded).toContain('filename="resume.pdf"');
  });
});

describe('telegram/handlers.ts', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('handles skip and applied updates immediately', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ ok: true, result: true }),
      })
    );

    const job = makeJob();
    const { client, update } = makeNotionMock(job);

    await handleTelegramUpdate(
      {
        update_id: 1,
        callback_query: {
          id: 'cb1',
          message: { message_id: 10, chat: { id: 8474045449 } },
          data: `skip:${job.shortId}`,
        },
      },
      makeDeps(client)
    );

    expect(update.mock.calls[0][0].properties.Status.select.name).toBe('Skipped');

    await handleTelegramUpdate(
      {
        update_id: 2,
        callback_query: {
          id: 'cb2',
          message: { message_id: 11, chat: { id: 8474045449 } },
          data: `applied:${job.shortId}`,
        },
      },
      makeDeps(client)
    );

    expect(update.mock.calls[1][0].properties.Status.select.name).toBe('Applied (Portal)');
  });

  it('marks Send Uncertain on timeout/5xx instead of resetting to Notified, and reconciles on retry', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (url: string) => {
        if (url.includes('/getFile')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              result: { file_path: 'docs/resume.pdf' },
            }),
          };
        }
        if (url.includes('/file/bot')) {
          return {
            ok: true,
            status: 200,
            arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, result: { message_id: 50 } }),
        };
      })
    );

    const job = makeJob();
    const { client, update } = makeNotionMock(job);
    const timeoutSend = vi.fn().mockRejectedValue(new Error('ETIMEDOUT'));

    await handleTelegramUpdate(
      {
        update_id: 3,
        callback_query: {
          id: 'cb3',
          message: { message_id: 12, chat: { id: 8474045449 } },
          data: `send:${job.shortId}`,
        },
      },
      makeDeps(client, { sendGmailFn: timeoutSend })
    );

    const lastStatus =
      update.mock.calls[update.mock.calls.length - 1][0].properties.Status.select.name;
    expect(lastStatus).toBe('Send Uncertain');

    // Now simulate Send Uncertain reconciliation finding the message in Sent
    const uncertainMock = makeNotionMock(makeJob({ status: 'Send Uncertain' }));
    const reconcileFn = vi.fn().mockResolvedValue('sent');
    const sendGmailFn = vi.fn();

    await handleTelegramUpdate(
      {
        update_id: 4,
        callback_query: {
          id: 'cb4',
          message: { message_id: 12, chat: { id: 8474045449 } },
          data: `send:${job.shortId}`,
        },
      },
      makeDeps(uncertainMock.client, { reconcileFn, sendGmailFn })
    );

    expect(sendGmailFn).not.toHaveBeenCalled();
    expect(
      uncertainMock.update.mock.calls[0][0].properties.Status.select.name
    ).toBe('Applied (Email)');
  });

  it('handles /start with empty and existing Notion waiting_jd state, /help, and unknown commands', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, result: { message_id: 101 } }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const job = makeJob();

    // 1. /start with empty waiting_jd state
    const emptyStateMock = makeNotionMock(job, '');
    await handleTelegramUpdate(
      {
        update_id: 10,
        message: { message_id: 30, chat: { id: 8474045449 }, text: '/start' },
      },
      makeDeps(emptyStateMock.client)
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const startBody = JSON.parse(fetchMock.mock.calls[0][1].body as string) as { text: string };
    expect(startBody.text).toContain('Welcome to AI Job Agent!');
    expect(startBody.text).toContain('Send /help to see available commands.');

    // 2. /start with existing waiting_jd state
    const existingStateMock = makeNotionMock(job, job.shortId);
    await handleTelegramUpdate(
      {
        update_id: 11,
        message: { message_id: 31, chat: { id: 8474045449 }, text: '/start' },
      },
      makeDeps(existingStateMock.client)
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const startBody2 = JSON.parse(fetchMock.mock.calls[1][1].body as string) as { text: string };
    expect(startBody2.text).toContain('Welcome to AI Job Agent!');

    // 3. /help
    await handleTelegramUpdate(
      {
        update_id: 12,
        message: { message_id: 32, chat: { id: 8474045449 }, text: '/help' },
      },
      makeDeps(emptyStateMock.client)
    );
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const helpBody = JSON.parse(fetchMock.mock.calls[2][1].body as string) as { text: string };
    expect(helpBody.text).toContain('Available commands:');
    expect(helpBody.text).toContain('Job card actions:');

    // 4. Unknown command when waiting_jd is empty
    await handleTelegramUpdate(
      {
        update_id: 13,
        message: { message_id: 33, chat: { id: 8474045449 }, text: '/unknown' },
      },
      makeDeps(emptyStateMock.client)
    );
    expect(fetchMock).toHaveBeenCalledTimes(4);
    const unknownBody = JSON.parse(fetchMock.mock.calls[3][1].body as string) as { text: string };
    expect(unknownBody.text).toContain('Unknown command.');
  });

  it('ignores short/command messages when waiting_jd is set, and dispatches tailor on full JD', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ ok: true, result: { message_id: 99 } }),
      })
    );

    const job = makeJob();
    const { client, append } = makeNotionMock(job, job.shortId);
    const dispatchFn = vi.fn().mockResolvedValue(undefined);

    // Unknown command while waiting_jd is set -> ignored as JD
    await handleTelegramUpdate(
      {
        update_id: 5,
        message: { message_id: 20, chat: { id: 8474045449 }, text: '/cancel' },
      } as TelegramUpdate,
      makeDeps(client, { dispatchFn })
    );
    expect(append).not.toHaveBeenCalled();
    expect(dispatchFn).not.toHaveBeenCalled();

    // Full JD (>= 100 chars) -> saved + dispatched
    const fullJd = 'We are hiring a Full Stack Engineer with React.js, TypeScript, Node.js, and MongoDB experience. '.repeat(2);
    await handleTelegramUpdate(
      {
        update_id: 6,
        message: { message_id: 21, chat: { id: 8474045449 }, text: fullJd },
      },
      makeDeps(client, { dispatchFn })
    );
    expect(append).toHaveBeenCalledTimes(1);
    expect(dispatchFn).toHaveBeenCalledWith(
      expect.objectContaining({ shortId: job.shortId, mode: 'tailor' })
    );
  });
});

describe('api/telegram.ts webhook security', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns 401 when X-Telegram-Bot-Api-Secret-Token is invalid', async () => {
    vi.stubEnv('NOTION_TOKEN', 'ntn_test');
    vi.stubEnv('NOTION_JOBS_DB_ID', 'jobs');
    vi.stubEnv('NOTION_STATE_DB_ID', 'state');
    vi.stubEnv('TELEGRAM_BOT_TOKEN', 'tg');
    vi.stubEnv('TELEGRAM_CHAT_ID', '8474045449');
    vi.stubEnv('TELEGRAM_WEBHOOK_SECRET', 'super-secret');
    vi.stubEnv('GITHUB_DISPATCH_TOKEN', 'gh');
    vi.stubEnv('GITHUB_REPO', 'owner/job-agent');

    const req = {
      method: 'POST',
      headers: { 'x-telegram-bot-api-secret-token': 'wrong-secret' },
      body: {},
    } as unknown as VercelRequest;

    const json = vi.fn();
    const status = vi.fn().mockReturnValue({ json });
    const res = { status } as unknown as VercelResponse;

    await webhookHandler(req, res);
    expect(status).toHaveBeenCalledWith(401);
  });

  it('accepts DISPATCH_TOKEN and REPO in webhook config', () => {
    const cfg = loadConfig('webhook', {
      NOTION_TOKEN: 'ntn_test',
      NOTION_JOBS_DB_ID: 'jobs',
      NOTION_STATE_DB_ID: 'state',
      TELEGRAM_BOT_TOKEN: 'tg',
      TELEGRAM_CHAT_ID: '8474045449',
      TELEGRAM_WEBHOOK_SECRET: 'super-secret',
      DISPATCH_TOKEN: 'pat_123',
      REPO: 'owner/job-agent',
    });

    expect(cfg.DISPATCH_TOKEN).toBe('pat_123');
    expect(cfg.REPO).toBe('owner/job-agent');
  });

  it('never invokes sendGmailFn when DRY_RUN=true or Gmail credentials are missing', async () => {
    const notionUpdate = vi.fn().mockResolvedValue({});
    const sendGmailFn = vi.fn();
    const sentMessages: string[] = [];

    const sampleJob = makeJob({
      status: 'Notified',
      recruiterEmail: 'hr@example.com',
      resumeFileId: 'tg-file-1',
    });

    const mockNotion = {
      databases: {
        query: vi.fn().mockImplementation(async (arg: { database_id: string }) => {
          if (arg.database_id === 'jobs-db') {
            return {
              results: [
                {
                  object: 'page',
                  id: 'page-1',
                  properties: {
                    'Job Title': { type: 'title', title: [{ plain_text: sampleJob.title }] },
                    Company: { type: 'rich_text', rich_text: [{ plain_text: sampleJob.company }] },
                    Location: { type: 'rich_text', rich_text: [{ plain_text: sampleJob.location }] },
                    Source: { type: 'select', select: { name: 'jooble' } },
                    Link: { type: 'url', url: sampleJob.url },
                    'Match Score': { type: 'number', number: 85 },
                    'Score Reason': { type: 'rich_text', rich_text: [] },
                    Status: { type: 'select', select: { name: 'Notified' } },
                    'Applied Date': { type: 'date', date: null },
                    'Follow-up Date': { type: 'date', date: null },
                    'Recruiter Email': { type: 'email', email: 'hr@example.com' },
                    'Resume File Name': { type: 'rich_text', rich_text: [{ plain_text: 'resume.pdf' }] },
                    'Resume File ID': { type: 'rich_text', rich_text: [{ plain_text: 'tg-file-1' }] },
                    'Learning Skills Used': { type: 'rich_text', rich_text: [] },
                    'Email Subject': { type: 'rich_text', rich_text: [{ plain_text: 'Subj' }] },
                    'Email Body': { type: 'rich_text', rich_text: [{ plain_text: 'Body' }] },
                    'Job ID': { type: 'rich_text', rich_text: [{ plain_text: sampleJob.id }] },
                    'Short ID': { type: 'rich_text', rich_text: [{ plain_text: sampleJob.shortId }] },
                    Notes: { type: 'rich_text', rich_text: [] },
                  },
                },
              ],
            };
          }
          return { results: [] };
        }),
      },
      pages: { update: notionUpdate },
    } as unknown as Client;

    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
        if (url.endsWith('/getFile')) {
          return {
            ok: true,
            json: async () => ({ ok: true, result: { file_path: 'docs/r.pdf' } }),
          };
        }
        if (url.includes('/file/bot')) {
          return {
            ok: true,
            arrayBuffer: async () => new TextEncoder().encode('%PDF-1.4').buffer,
          };
        }
        if (url.endsWith('/sendMessage')) {
          const parsed = JSON.parse(String(init?.body ?? '{}')) as { text?: string };
          if (parsed.text) sentMessages.push(parsed.text);
        }
        return { ok: true, json: async () => ({ ok: true, result: { message_id: 1 } }) };
      })
    );

    // 1) Missing Gmail credentials must reject before Notion transitions to Sending
    await handleTelegramUpdate(
      {
        update_id: 201,
        callback_query: {
          id: 'cb-cred',
          data: `send:${sampleJob.shortId}`,
          message: { message_id: 5, chat: { id: 8474045449 } },
        },
      },
      {
        notion: mockNotion,
        jobsDbId: 'jobs-db',
        stateDbId: 'state-db',
        telegramToken: 'tok',
        telegramChatId: '8474045449',
        googleClientId: '',
        googleClientSecret: 'sec',
        googleRefreshToken: 'ref',
        githubDispatchToken: 'pat',
        githubRepo: 'o/r',
        dailySendCap: 15,
        dryRun: false,
        sendGmailFn,
      }
    );

    expect(sendGmailFn).not.toHaveBeenCalled();
    expect(notionUpdate).not.toHaveBeenCalled();
    expect(sentMessages.at(-1)).toContain('Gmail OAuth credentials are not configured');

    // 2) DRY_RUN=true never invokes sendGmailFn even with valid credentials
    await handleTelegramUpdate(
      {
        update_id: 202,
        callback_query: {
          id: 'cb-dry',
          data: `send:${sampleJob.shortId}`,
          message: { message_id: 5, chat: { id: 8474045449 } },
        },
      },
      {
        notion: mockNotion,
        jobsDbId: 'jobs-db',
        stateDbId: 'state-db',
        telegramToken: 'tok',
        telegramChatId: '8474045449',
        googleClientId: 'cid',
        googleClientSecret: 'sec',
        googleRefreshToken: 'ref',
        githubDispatchToken: 'pat',
        githubRepo: 'o/r',
        dailySendCap: 15,
        dryRun: true,
        sendGmailFn,
      }
    );

    expect(sendGmailFn).not.toHaveBeenCalled();
    expect(sentMessages.at(-1)).toContain('[DRY_RUN]');
  });

  it('rejects invalid recipients and CRLF injection, sanitizes attachment filename, and preserves Unicode + X-Job-Agent-Id', () => {
    expect(() =>
      buildRawMimeEmail({
        to: 'not-an-email',
        subject: 'Hi',
        body: 'Body',
        attachmentBuffer: Buffer.from('%PDF'),
        attachmentName: 'resume.pdf',
        jobAgentId: 'abc123',
      })
    ).toThrow(/Invalid recipient email/);

    expect(() =>
      buildRawMimeEmail({
        to: 'hr@example.com\r\nBcc: evil@attacker.com',
        subject: 'Hi',
        body: 'Body',
        attachmentBuffer: Buffer.from('%PDF'),
        attachmentName: 'resume.pdf',
        jobAgentId: 'abc123',
      })
    ).toThrow(/control characters/);

    const encoded = buildRawMimeEmail({
      to: 'hr@example.com',
      subject: 'Application\r\nBcc: evil@attacker.com',
      body: 'Hi Team — building React & Node.js apps! 🚀',
      attachmentBuffer: Buffer.from('%PDF'),
      attachmentName: 'resume"\r\nX-Injected: bad.pdf',
      jobAgentId: 'job123',
    });

    const decoded = Buffer.from(encoded, 'base64url').toString('utf8');
    expect(decoded).toContain('To: hr@example.com');
    expect(decoded).toContain('X-Job-Agent-Id: job123');
    expect(decoded).toContain('Subject: Application Bcc: evil@attacker.com');
    expect(decoded).not.toContain('filename="resume"\r\n');
    expect(decoded).toContain('Hi Team — building React & Node.js apps! 🚀');
  });

  it('uses Asia/Kolkata date boundary for daily send cap', async () => {
    const notionUpdate = vi.fn().mockResolvedValue({});
    const sendGmailFn = vi.fn();
    const sentMessages: string[] = [];

    // 2026-12-16T19:00:00Z is already 2026-12-17 00:30 IST!
    const istNextDay = new Date('2026-12-16T19:00:00.000Z');

    const mockNotion = {
      databases: {
        query: vi.fn().mockImplementation(async (arg: { database_id: string }) => {
          if (arg.database_id === 'jobs-db') {
            return {
              results: [
                {
                  object: 'page',
                  id: 'page-1',
                  properties: {
                    'Job Title': { type: 'title', title: [{ plain_text: 'Role' }] },
                    Company: { type: 'rich_text', rich_text: [{ plain_text: 'Co' }] },
                    Location: { type: 'rich_text', rich_text: [{ plain_text: 'Chennai' }] },
                    Source: { type: 'select', select: { name: 'jooble' } },
                    Link: { type: 'url', url: 'https://example.com' },
                    'Match Score': { type: 'number', number: 85 },
                    'Score Reason': { type: 'rich_text', rich_text: [] },
                    Status: { type: 'select', select: { name: 'Notified' } },
                    'Applied Date': { type: 'date', date: null },
                    'Follow-up Date': { type: 'date', date: null },
                    'Recruiter Email': { type: 'email', email: 'hr@example.com' },
                    'Resume File Name': { type: 'rich_text', rich_text: [{ plain_text: 'resume.pdf' }] },
                    'Resume File ID': { type: 'rich_text', rich_text: [{ plain_text: 'tg-1' }] },
                    'Learning Skills Used': { type: 'rich_text', rich_text: [] },
                    'Email Subject': { type: 'rich_text', rich_text: [{ plain_text: 'Subj' }] },
                    'Email Body': { type: 'rich_text', rich_text: [{ plain_text: 'Body' }] },
                    'Job ID': { type: 'rich_text', rich_text: [{ plain_text: 'a'.repeat(40) }] },
                    'Short ID': { type: 'rich_text', rich_text: [{ plain_text: 'a'.repeat(12) }] },
                    Notes: { type: 'rich_text', rich_text: [] },
                  },
                },
              ],
            };
          }
          // State DB has 15 sends on 2026-12-16 (UTC day), so 2026-12-17 IST must reset to 0!
          return {
            results: [
              {
                object: 'page',
                id: 'state-1',
                properties: {
                  Value: {
                    type: 'rich_text',
                    rich_text: [{ plain_text: JSON.stringify({ date: '2026-12-16', count: 15 }) }],
                  },
                },
              },
            ],
          };
        }),
      },
      pages: { update: notionUpdate },
    } as unknown as Client;

    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
        if (url.endsWith('/getFile')) {
          return { ok: true, json: async () => ({ ok: true, result: { file_path: 'docs/r.pdf' } }) };
        }
        if (url.includes('/file/bot')) {
          return { ok: true, arrayBuffer: async () => new TextEncoder().encode('%PDF').buffer };
        }
        if (url.endsWith('/sendMessage')) {
          const parsed = JSON.parse(String(init?.body ?? '{}')) as { text?: string };
          if (parsed.text) sentMessages.push(parsed.text);
        }
        return { ok: true, json: async () => ({ ok: true, result: { message_id: 1 } }) };
      })
    );

    await handleTelegramUpdate(
      {
        update_id: 203,
        callback_query: {
          id: 'cb-ist',
          data: `send:${'a'.repeat(12)}`,
          message: { message_id: 5, chat: { id: 8474045449 } },
        },
      },
      {
        notion: mockNotion,
        jobsDbId: 'jobs-db',
        stateDbId: 'state-db',
        telegramToken: 'tok',
        telegramChatId: '8474045449',
        googleClientId: 'cid',
        googleClientSecret: 'sec',
        googleRefreshToken: 'ref',
        githubDispatchToken: 'pat',
        githubRepo: 'o/r',
        dailySendCap: 15,
        dryRun: true,
        timezone: 'Asia/Kolkata',
        now: istNextDay,
        sendGmailFn,
      }
    );

    // Must NOT be blocked by yesterday's 15 sends because it's already 2026-12-17 in IST!
    expect(sentMessages.at(-1)).toContain('[DRY_RUN]');
    expect(sentMessages.at(-1)).not.toContain('Daily send cap');
  });
});
