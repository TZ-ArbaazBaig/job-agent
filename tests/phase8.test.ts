import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Client } from '@notionhq/client';
import {
  checkRepliesAndFollowUps,
  classifyReplyText,
  reconcilePendingSends,
} from '../src/mail/replies.js';
import { sendDailySummaryIfDue } from '../src/jobs/summary.js';
import type { Job } from '../src/types.js';

function makeJob(overrides: Partial<Job> = {}): Job {
  return {
    id: 'r'.repeat(40),
    shortId: 'r'.repeat(12),
    canonicalUrl: 'https://example.com/job/1',
    title: 'Full Stack Developer',
    company: 'Acme',
    location: 'Chennai',
    source: 'adzuna',
    url: 'https://example.com/job/1',
    description: 'JD',
    recruiterEmail: 'hr@acme.test',
    score: 85,
    scoreReason: 'Good match',
    status: 'Applied (Email)',
    sendAttemptedAt: null,
    learningUsed: [],
    resumeFileId: null,
    resumeFileName: null,
    emailSubject: 'Application',
    emailBody: 'Body',
    notionPageId: 'page-1',
    appliedDate: '2026-12-10',
    followUpDate: '2026-12-17',
    ...overrides,
  };
}

function jobToNotionPage(job: Job) {
  return {
    object: 'page',
    id: job.notionPageId ?? 'page-1',
    properties: {
      'Job Title': { type: 'title', title: [{ plain_text: job.title }] },
      Company: { type: 'rich_text', rich_text: [{ plain_text: job.company }] },
      Location: { type: 'rich_text', rich_text: [{ plain_text: job.location }] },
      Source: { type: 'select', select: { name: job.source } },
      Link: { type: 'url', url: job.canonicalUrl },
      'Match Score': { type: 'number', number: job.score },
      'Score Reason': { type: 'rich_text', rich_text: [] },
      Status: { type: 'select', select: { name: job.status } },
      'Applied Date': { type: 'date', date: job.appliedDate ? { start: job.appliedDate } : null },
      'Follow-up Date': { type: 'date', date: job.followUpDate ? { start: job.followUpDate } : null },
      'Send Attempted At': { type: 'date', date: job.sendAttemptedAt ? { start: job.sendAttemptedAt } : null },
      'Recruiter Email': { type: 'email', email: job.recruiterEmail },
      'Resume File Name': { type: 'rich_text', rich_text: [] },
      'Resume File ID': { type: 'rich_text', rich_text: [] },
      'Learning Skills Used': { type: 'rich_text', rich_text: [] },
      'Email Subject': { type: 'rich_text', rich_text: [] },
      'Email Body': { type: 'rich_text', rich_text: [] },
      'Job ID': { type: 'rich_text', rich_text: [{ plain_text: job.id }] },
      'Short ID': { type: 'rich_text', rich_text: [{ plain_text: job.shortId }] },
      Notes: { type: 'rich_text', rich_text: [] },
    },
  };
}

describe('Phase 8: reply classification, reconciliation, and summary', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('classifies Interview, Rejected, and Replied messages', () => {
    expect(
      classifyReplyText('Interview Invitation', 'Let us schedule a call.')
    ).toBe('Interview');
    expect(
      classifyReplyText('Update on your application', 'Unfortunately we are not moving forward.')
    ).toBe('Rejected');
    expect(
      classifyReplyText('Thanks for applying', 'We received your profile.')
    ).toBe('Replied');
  });

  it('reconciles Send Uncertain and stale Sending jobs', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ ok: true, result: { message_id: 1 } }),
      })
    );

    const uncertain = makeJob({ notionPageId: 'p1', status: 'Send Uncertain' });
    const stale = makeJob({
      notionPageId: 'p2',
      status: 'Sending',
      sendAttemptedAt: '2026-12-15T00:00:00.000Z',
    });

    const query = vi
      .fn()
      .mockResolvedValueOnce({ results: [jobToNotionPage(uncertain)], has_more: false })
      .mockResolvedValueOnce({ results: [jobToNotionPage(stale)], has_more: false });
    const update = vi.fn().mockResolvedValue({});
    const notion = { databases: { query }, pages: { update } } as unknown as Client;

    const reconcileFn = vi
      .fn()
      .mockResolvedValueOnce('sent')
      .mockResolvedValueOnce('not_sent');

    const res = await reconcilePendingSends({
      notion,
      jobsDbId: 'jobs-db',
      telegramToken: 'tok',
      telegramChatId: '123',
      gmailAuth: { clientId: 'c', clientSecret: 's', refreshToken: 'r' },
      now: new Date('2026-12-15T01:00:00.000Z'),
      reconcileFn,
    });

    expect(res).toEqual({ promoted: 1, reset: 1 });
    expect(update.mock.calls[0][0].properties.Status.select.name).toBe('Applied (Email)');
    expect(update.mock.calls[1][0].properties.Status.select.name).toBe('Notified');
  });

  it('handles reply detection, 14-day No Response, and follow-up reminders', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ ok: true, result: { message_id: 1 } }),
      })
    );

    const repliedJob = makeJob({ notionPageId: 'p1', appliedDate: '2026-12-12' });
    const oldJob = makeJob({
      notionPageId: 'p2',
      appliedDate: '2026-11-25',
      followUpDate: '2026-12-02',
    });
    const followUpJob = makeJob({
      notionPageId: 'p3',
      appliedDate: '2026-12-08',
      followUpDate: '2026-12-15',
    });

    const query = vi
      .fn()
      .mockResolvedValueOnce({
        results: [jobToNotionPage(repliedJob), jobToNotionPage(oldJob)],
        has_more: false,
      })
      .mockResolvedValueOnce({
        results: [jobToNotionPage(followUpJob)],
        has_more: false,
      });
    const update = vi.fn().mockResolvedValue({});
    const notion = { databases: { query }, pages: { update } } as unknown as Client;

    const findReplyFn = vi
      .fn()
      .mockResolvedValueOnce({
        messageId: 'msg-1',
        subject: 'Schedule Interview',
        snippet: 'Can we schedule a technical round?',
      })
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null);

    const res = await checkRepliesAndFollowUps({
      notion,
      jobsDbId: 'jobs-db',
      telegramToken: 'tok',
      telegramChatId: '123',
      gmailAuth: { clientId: 'c', clientSecret: 's', refreshToken: 'r' },
      now: new Date('2026-12-15T08:00:00.000Z'),
      findReplyFn,
    });

    expect(res).toEqual({ replies: 1, noResponse: 1, followUps: 1 });
    expect(update.mock.calls[0][0].properties.Status.select.name).toBe('Interview');
    expect(update.mock.calls[1][0].properties.Status.select.name).toBe('No Response');
  });

  it('sends daily summary once per day after 06:00 IST', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ ok: true, result: { message_id: 1 } }),
      })
    );

    const query = vi
      .fn()
      // last_summary_date -> null
      .mockResolvedValueOnce({ results: [] })
      // 6 listByStatus calls
      .mockResolvedValue({ results: [], has_more: false });
    const create = vi.fn().mockResolvedValue({ id: 'state-1' });
    const notion = { databases: { query }, pages: { create } } as unknown as Client;

    // 07:00 IST (01:30 UTC) -> should send
    const sent = await sendDailySummaryIfDue({
      notion,
      jobsDbId: 'jobs-db',
      stateDbId: 'state-db',
      telegramToken: 'tok',
      telegramChatId: '123',
      timezone: 'Asia/Kolkata',
      now: new Date('2026-12-15T01:30:00.000Z'),
    });
    expect(sent).toBe(true);
    expect(create).toHaveBeenCalledTimes(1);

    // 04:00 IST (22:30 UTC prev day) -> before 06:00 IST, skipped
    const tooEarly = await sendDailySummaryIfDue({
      notion,
      jobsDbId: 'jobs-db',
      stateDbId: 'state-db',
      telegramToken: 'tok',
      telegramChatId: '123',
      timezone: 'Asia/Kolkata',
      now: new Date('2026-12-14T22:30:00.000Z'),
    });
    expect(tooEarly).toBe(false);
  });

  it('executes Notion queries sequentially (max 1 in-flight) in summary and replies', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ ok: true, result: { message_id: 1 } }),
      })
    );

    let inFlight = 0;
    let maxInFlight = 0;

    const query = vi.fn().mockImplementation(async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight -= 1;
      return { results: [], has_more: false };
    });

    const notion = {
      databases: { query },
      pages: { create: vi.fn().mockResolvedValue({ id: 's1' }), update: vi.fn() },
    } as unknown as Client;

    await checkRepliesAndFollowUps({
      notion,
      jobsDbId: 'jobs-db',
      telegramToken: 'tok',
      telegramChatId: '123',
      gmailAuth: { clientId: 'c', clientSecret: 's', refreshToken: 'r' },
    });

    await sendDailySummaryIfDue({
      notion,
      jobsDbId: 'jobs-db',
      stateDbId: 'state-db',
      telegramToken: 'tok',
      telegramChatId: '123',
      timezone: 'Asia/Kolkata',
      now: new Date('2026-12-15T01:30:00.000Z'),
    });

    expect(maxInFlight).toBe(1);
    expect(query).toHaveBeenCalledTimes(10); // 2 in replies + 1 getState + 6 in summary + 1 setState
  });
});
