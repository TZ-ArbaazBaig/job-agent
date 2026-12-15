import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  answerCallbackQuery,
  downloadFile,
  getFile,
  isAllowedChat,
  sendDocument,
  sendMessage,
} from '../src/telegram/bot.js';
import {
  buildCancelJdKeyboard,
  buildJobCardButtons,
  decodeCallbackData,
  encodeCallbackData,
  formatJobCardText,
} from '../src/telegram/cards.js';
import type { Job } from '../src/types.js';

function makeJob(overrides: Partial<Job> = {}): Job {
  return {
    id: '1'.repeat(40),
    shortId: '1'.repeat(12),
    canonicalUrl: 'https://example.com/job/1',
    title: 'Flutter Developer',
    company: 'TechCo',
    location: 'Chennai',
    source: 'adzuna',
    url: 'https://example.com/job/1',
    description: null,
    recruiterEmail: null,
    score: 82,
    scoreReason: 'Good Flutter match',
    status: 'Notified',
    sendAttemptedAt: null,
    learningUsed: [],
    resumeFileId: null,
    resumeFileName: null,
    emailSubject: null,
    emailBody: null,
    notionPageId: null,
    ...overrides,
  };
}

describe('Telegram callback encoding and allow-list', () => {
  it('encodes and decodes callback data within 64 bytes', () => {
    const data = encodeCallbackData('tailor', 'abc123def456');
    expect(data).toBe('tailor:abc123def456');
    expect(decodeCallbackData(data)).toEqual({
      action: 'tailor',
      shortId: 'abc123def456',
    });
  });

  it('rejects callback payloads longer than 64 bytes', () => {
    expect(() => encodeCallbackData('cancel_jd', 'x'.repeat(60))).toThrow(
      /64 bytes/
    );
  });

  it('enforces chat ID allow-list', () => {
    expect(isAllowedChat(8474045449, '8474045449')).toBe(true);
    expect(isAllowedChat('8474045449', '8474045449')).toBe(true);
    expect(isAllowedChat('999999', '8474045449')).toBe(false);
    expect(isAllowedChat(undefined, '8474045449')).toBe(false);
  });
});

describe('Telegram card button visibility rules', () => {
  it('shows Tailor, Applied, Skip when there is no JD, PDF, or recruiter email', () => {
    const markup = buildJobCardButtons(makeJob());
    const buttons = markup.inline_keyboard.flat().map((b) => b.text);
    expect(buttons).toEqual(['Tailor', 'Applied', 'Skip']);
  });

  it('hides Tailor and Send when JD and PDF exist without recruiter email', () => {
    const markup = buildJobCardButtons(
      makeJob({ description: 'Full JD', resumeFileId: 'file_123' })
    );
    const buttons = markup.inline_keyboard.flat().map((b) => b.text);
    expect(buttons).toEqual(['Applied', 'Skip']);
  });

  it('shows Send and Remove learning skills when recruiterEmail, PDF, and learningUsed exist', () => {
    const job = makeJob({
      description: 'Full JD',
      resumeFileId: 'file_123',
      recruiterEmail: 'hr@techco.test',
      learningUsed: ['Docker', 'Redis'],
      emailSubject: 'Application',
      emailBody: 'Hello team',
    });
    const markup = buildJobCardButtons(job);
    const buttons = markup.inline_keyboard.flat().map((b) => b.text);
    expect(buttons).toEqual([
      'Send',
      'Remove learning skills',
      'Applied',
      'Skip',
    ]);

    const cardText = formatJobCardText(job);
    expect(cardText).toContain('Learning skills added: Docker, Redis');
    expect(cardText).toContain('Subject: Application');
  });

  it('builds Cancel button for waiting_jd prompt', () => {
    const kb = buildCancelJdKeyboard('abc123');
    expect(kb.inline_keyboard[0][0]).toEqual({
      text: 'Cancel',
      callback_data: 'cancel_jd:abc123',
    });
  });
});

describe('Telegram Bot API client', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sendMessage and answerCallbackQuery call Telegram API', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ ok: true, result: { message_id: 42 } }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ ok: true, result: true }),
      });

    vi.stubGlobal('fetch', fetchMock);

    const msgId = await sendMessage('tok', '123', 'Hello');
    expect(msgId).toBe(42);
    await answerCallbackQuery('tok', 'cb_1', 'Done');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('sendDocument returns fileId and getFile + downloadFile return Buffer', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          result: { message_id: 10, document: { file_id: 'tg_file_999' } },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          result: { file_path: 'documents/resume.pdf', file_size: 4 },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer,
      });

    vi.stubGlobal('fetch', fetchMock);

    const doc = await sendDocument(
      'tok',
      '123',
      Buffer.from('pdf'),
      'resume.pdf'
    );
    expect(doc).toEqual({ messageId: 10, fileId: 'tg_file_999' });

    const meta = await getFile('tok', doc.fileId);
    expect(meta.filePath).toBe('documents/resume.pdf');

    const bytes = await downloadFile('tok', meta.filePath);
    expect(bytes).toEqual(Buffer.from([1, 2, 3, 4]));
  });
});
