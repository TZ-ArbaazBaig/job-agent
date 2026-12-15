import { describe, expect, it, vi } from 'vitest';
import type { Client } from '@notionhq/client';
import type { PageObjectResponse } from '@notionhq/client/build/src/api-endpoints.js';
import { loadConfig } from '../src/config.js';
import { wrapNotionClient } from '../src/notion/client.js';
import {
  createJob,
  findByShortId,
  findDuplicateJob,
  NOTION_TEXT_LIMIT,
  readJdFromPageBody,
  saveJdToPageBody,
  splitIntoChunks,
  truncateForNotion,
} from '../src/notion/jobsRepo.js';
import { getState, setState } from '../src/notion/stateRepo.js';
import type { Job } from '../src/types.js';

function makeSampleJob(overrides: Partial<Job> = {}): Job {
  return {
    id: 'a'.repeat(40),
    shortId: 'a'.repeat(12),
    canonicalUrl: 'https://example.com/jobs/123',
    title: 'Full Stack Developer',
    company: 'Acme Tech',
    location: 'Chennai',
    source: 'adzuna',
    url: 'https://example.com/jobs/123',
    description: 'Build TypeScript and React apps.',
    recruiterEmail: 'hr@acme.test',
    score: 85,
    scoreReason: 'Strong match',
    status: 'New',
    sendAttemptedAt: null,
    learningUsed: ['Docker'],
    resumeFileId: null,
    resumeFileName: null,
    emailSubject: null,
    emailBody: null,
    notionPageId: null,
    ...overrides,
  };
}

function makeNotionPage(job: Job, pageId = 'page-1'): PageObjectResponse {
  return {
    object: 'page',
    id: pageId,
    created_time: '2026-12-15T00:00:00.000Z',
    last_edited_time: '2026-12-15T00:00:00.000Z',
    created_by: { object: 'user', id: 'u1' },
    last_edited_by: { object: 'user', id: 'u1' },
    cover: null,
    icon: null,
    parent: { type: 'database_id', database_id: 'jobs-db' },
    archived: false,
    in_trash: false,
    url: 'https://notion.so/page-1',
    public_url: null,
    properties: {
      'Job Title': {
        id: 'title',
        type: 'title',
        title: [{ type: 'text', text: { content: job.title, link: null }, annotations: { bold: false, italic: false, strikethrough: false, underline: false, code: false, color: 'default' }, plain_text: job.title, href: null }],
      },
      Company: {
        id: 'company',
        type: 'rich_text',
        rich_text: [{ type: 'text', text: { content: job.company, link: null }, annotations: { bold: false, italic: false, strikethrough: false, underline: false, code: false, color: 'default' }, plain_text: job.company, href: null }],
      },
      Location: {
        id: 'loc',
        type: 'rich_text',
        rich_text: [{ type: 'text', text: { content: job.location, link: null }, annotations: { bold: false, italic: false, strikethrough: false, underline: false, code: false, color: 'default' }, plain_text: job.location, href: null }],
      },
      Source: {
        id: 'src',
        type: 'select',
        select: { id: 's1', name: job.source, color: 'blue' },
      },
      Link: {
        id: 'link',
        type: 'url',
        url: job.canonicalUrl,
      },
      'Match Score': {
        id: 'score',
        type: 'number',
        number: job.score,
      },
      'Score Reason': {
        id: 'sr',
        type: 'rich_text',
        rich_text: job.scoreReason ? [{ type: 'text', text: { content: job.scoreReason, link: null }, annotations: { bold: false, italic: false, strikethrough: false, underline: false, code: false, color: 'default' }, plain_text: job.scoreReason, href: null }] : [],
      },
      Status: {
        id: 'status',
        type: 'select',
        select: { id: 'st1', name: job.status, color: 'green' },
      },
      'Applied Date': { id: 'ad', type: 'date', date: null },
      'Follow-up Date': { id: 'fd', type: 'date', date: null },
      'Send Attempted At': { id: 'sa', type: 'date', date: null },
      'Recruiter Email': { id: 're', type: 'email', email: job.recruiterEmail },
      'Resume File Name': { id: 'rfn', type: 'rich_text', rich_text: [] },
      'Resume File ID': { id: 'rfi', type: 'rich_text', rich_text: [] },
      'Learning Skills Used': {
        id: 'lsu',
        type: 'rich_text',
        rich_text: [{ type: 'text', text: { content: job.learningUsed.join(', '), link: null }, annotations: { bold: false, italic: false, strikethrough: false, underline: false, code: false, color: 'default' }, plain_text: job.learningUsed.join(', '), href: null }],
      },
      'Email Subject': { id: 'es', type: 'rich_text', rich_text: [] },
      'Email Body': { id: 'eb', type: 'rich_text', rich_text: [] },
      'Job ID': {
        id: 'jid',
        type: 'rich_text',
        rich_text: [{ type: 'text', text: { content: job.id, link: null }, annotations: { bold: false, italic: false, strikethrough: false, underline: false, code: false, color: 'default' }, plain_text: job.id, href: null }],
      },
      'Short ID': {
        id: 'sid',
        type: 'rich_text',
        rich_text: [{ type: 'text', text: { content: job.shortId, link: null }, annotations: { bold: false, italic: false, strikethrough: false, underline: false, code: false, color: 'default' }, plain_text: job.shortId, href: null }],
      },
      Notes: { id: 'notes', type: 'rich_text', rich_text: [] },
    },
  };
}

describe('config validation', () => {
  it('loads valid phase1 config with defaults', () => {
    const cfg = loadConfig('phase1', {
      NOTION_TOKEN: 'ntn_test',
      NOTION_JOBS_DB_ID: 'jobs-1',
      NOTION_STATE_DB_ID: 'state-1',
    });

    expect(cfg.DRY_RUN).toBe(true);
    expect(cfg.MIN_SCORE).toBe(70);
    expect(cfg.DEDUPE_WINDOW_DAYS).toBe(90);
    expect(cfg.TIMEZONE).toBe('Asia/Kolkata');
    expect(cfg.GEMINI_MODEL).toBe('gemini-3.5-flash-lite');

    const overridden = loadConfig('phase1', {
      NOTION_TOKEN: 'ntn_test',
      NOTION_JOBS_DB_ID: 'jobs-1',
      NOTION_STATE_DB_ID: 'state-1',
      GEMINI_MODEL: 'gemini-custom-model',
    });
    expect(overridden.GEMINI_MODEL).toBe('gemini-custom-model');
  });

  it('fails fast when required Notion keys are missing', () => {
    expect(() => loadConfig('phase1', {})).toThrow(/NOTION_TOKEN/);
  });

  it('enforces webhook-only keys only in webhook mode', () => {
    expect(() =>
      loadConfig('webhook', {
        NOTION_TOKEN: 'ntn_test',
        NOTION_JOBS_DB_ID: 'jobs-1',
        NOTION_STATE_DB_ID: 'state-1',
      })
    ).toThrow(/TELEGRAM_WEBHOOK_SECRET/);
  });
});

describe('Notion 2000-char safety helpers', () => {
  it('truncates strings above NOTION_TEXT_LIMIT', () => {
    const longText = 'x'.repeat(2500);
    const truncated = truncateForNotion(longText);
    expect(truncated.length).toBe(NOTION_TEXT_LIMIT);
    expect(truncated.endsWith('...')).toBe(true);
  });

  it('splits long JDs into chunks under 2000 chars', () => {
    const jd = 'a'.repeat(4500);
    const chunks = splitIntoChunks(jd);
    expect(chunks).toHaveLength(3);
    expect(chunks.every((c) => c.length <= NOTION_TEXT_LIMIT)).toBe(true);
    expect(chunks.join('')).toBe(jd);
  });
});

describe('Notion jobsRepo & stateRepo', () => {
  it('finds duplicate job within rolling window and avoids creating a second row', async () => {
    const sample = makeSampleJob();
    const page = makeNotionPage(sample);
    const query = vi.fn().mockResolvedValue({
      results: [page],
      has_more: false,
      next_cursor: null,
    });

    const mockClient = { databases: { query } } as unknown as Client;
    const now = new Date('2026-12-15T12:00:00.000Z');

    const dup = await findDuplicateJob(
      mockClient,
      'jobs-db',
      sample.canonicalUrl,
      sample.id,
      90,
      now
    );

    expect(dup?.id).toBe(sample.id);
    expect(query).toHaveBeenCalledTimes(1);
    const filterArg = query.mock.calls[0][0].filter;
    expect(filterArg.and[0].created_time.on_or_after).toBe('2026-09-16T12:00:00.000Z');
  });

  it('looks up job by shortId', async () => {
    const sample = makeSampleJob();
    const page = makeNotionPage(sample);
    const query = vi.fn().mockResolvedValue({
      results: [page],
      has_more: false,
      next_cursor: null,
    });

    const mockClient = { databases: { query } } as unknown as Client;
    const found = await findByShortId(mockClient, 'jobs-db', sample.shortId);

    expect(found?.shortId).toBe(sample.shortId);
    expect(found?.title).toBe(sample.title);
    expect(found?.learningUsed).toEqual(['Docker']);
  });

  it('creates job and writes JD to page body, then reads it back', async () => {
    const sample = makeSampleJob({ description: 'a'.repeat(2500) });
    const create = vi.fn().mockResolvedValue({ id: 'page-99' });
    const append = vi.fn().mockResolvedValue({});
    const list = vi.fn().mockResolvedValue({
      results: [
        {
          type: 'paragraph',
          paragraph: { rich_text: [{ plain_text: 'a'.repeat(1990) }] },
        },
        {
          type: 'paragraph',
          paragraph: { rich_text: [{ plain_text: 'a'.repeat(510) }] },
        },
      ],
      has_more: false,
      next_cursor: null,
    });

    const mockClient = {
      pages: { create },
      blocks: { children: { append, list } },
    } as unknown as Client;

    const created = await createJob(mockClient, 'jobs-db', sample);
    expect(created.notionPageId).toBe('page-99');
    expect(append).toHaveBeenCalledTimes(1);
    expect(append.mock.calls[0][0].children).toHaveLength(2);

    const jd = await readJdFromPageBody(mockClient, 'page-99');
    expect(jd.length).toBe(2500);
  });

  it('reads and updates stateRepo values', async () => {
    const query = vi
      .fn()
      .mockResolvedValueOnce({ results: [] })
      .mockResolvedValueOnce({
        results: [
          {
            object: 'page',
            id: 'state-1',
            properties: {
              Value: {
                type: 'rich_text',
                rich_text: [{ plain_text: 'abc123' }],
              },
            },
          },
        ],
      });
    const create = vi.fn().mockResolvedValue({ id: 'state-1' });
    const update = vi.fn().mockResolvedValue({});

    const mockClient = {
      databases: { query },
      pages: { create, update },
    } as unknown as Client;

    await setState(mockClient, 'state-db', 'waiting_jd', 'abc123');
    expect(create).toHaveBeenCalledTimes(1);

    const val = await getState(mockClient, 'state-db', 'waiting_jd');
    expect(val).toBe('abc123');
  });

  it('saveJdToPageBody ignores empty strings', async () => {
    const append = vi.fn();
    const mockClient = {
      blocks: { children: { append } },
    } as unknown as Client;

    await saveJdToPageBody(mockClient, 'page-1', '');
    expect(append).not.toHaveBeenCalled();
  });

  it('retries Notion 429 errors respecting Retry-After and bounds retries', async () => {
    const sleepCalls: number[] = [];
    const query = vi
      .fn()
      .mockRejectedValueOnce({
        status: 429,
        code: 'rate_limited',
        message: 'You have been rate limited.',
        headers: { 'retry-after': '2' },
      })
      .mockResolvedValueOnce({ results: [], has_more: false });

    const client = wrapNotionClient(
      {
        databases: { query },
        pages: { create: vi.fn(), update: vi.fn() },
        blocks: { children: { append: vi.fn(), list: vi.fn() } },
      } as unknown as Client,
      {
        minIntervalMs: 0,
        maxRetries: 2,
        baseDelayMs: 100,
        random: () => 0.5,
        sleep: async (ms) => {
          sleepCalls.push(ms);
        },
      }
    );

    const found = await findByShortId(client, 'jobs-db', 'abc');
    expect(found).toBeNull();
    expect(query).toHaveBeenCalledTimes(2);
    expect(sleepCalls[0]).toBeGreaterThanOrEqual(2000);

    // Bounded retries: fails after maxRetries + 1 attempts (no infinite loop)
    const always429 = vi.fn().mockRejectedValue({
      status: 429,
      code: 'rate_limited',
      message: 'You have been rate limited.',
    });
    const boundedClient = wrapNotionClient(
      {
        databases: { query: always429 },
        pages: { create: vi.fn(), update: vi.fn() },
        blocks: { children: { append: vi.fn(), list: vi.fn() } },
      } as unknown as Client,
      {
        minIntervalMs: 0,
        maxRetries: 2,
        baseDelayMs: 10,
        random: () => 0,
        sleep: async () => {},
      }
    );

    await expect(findByShortId(boundedClient, 'jobs-db', 'abc')).rejects.toMatchObject({
      status: 429,
    });
    expect(always429).toHaveBeenCalledTimes(3);
  });
});
