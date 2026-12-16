import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  assertValidOnePagePdf,
  runGmailSelfTest,
  SELF_TEST_BODY,
  SELF_TEST_SUBJECT,
} from '../src/mail/selfTest.js';

const validEnv = {
  GOOGLE_CLIENT_ID: 'client-id',
  GOOGLE_CLIENT_SECRET: 'client-secret',
  GOOGLE_REFRESH_TOKEN: 'refresh-token',
};

describe('Isolated Gmail self-test (src/mail/selfTest.ts)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('refuses to send when --confirm-self-send flag is missing', async () => {
    const sendGmailFn = vi.fn();
    await expect(
      runGmailSelfTest({
        argv: [],
        env: validEnv,
        sendGmailFn,
      })
    ).rejects.toThrow(/--confirm-self-send/);
    expect(sendGmailFn).not.toHaveBeenCalled();
  });

  it('refuses to send when Gmail credentials are missing', async () => {
    const sendGmailFn = vi.fn();
    await expect(
      runGmailSelfTest({
        argv: ['--confirm-self-send'],
        env: { GOOGLE_CLIENT_ID: 'id' },
        sendGmailFn,
      })
    ).rejects.toThrow(/Missing Gmail credentials/);
    expect(sendGmailFn).not.toHaveBeenCalled();
  });

  it('aborts when Gmail profile lookup fails', async () => {
    const sendGmailFn = vi.fn();
    await expect(
      runGmailSelfTest({
        argv: ['--confirm-self-send'],
        env: validEnv,
        getProfileEmailFn: vi.fn().mockRejectedValue(new Error('invalid_grant')),
        sendGmailFn,
      })
    ).rejects.toThrow(/invalid_grant/);
    expect(sendGmailFn).not.toHaveBeenCalled();
  });

  it('refuses to send when authenticated Gmail address mismatches master_profile.json', async () => {
    const sendGmailFn = vi.fn();
    await expect(
      runGmailSelfTest({
        argv: ['--confirm-self-send'],
        env: validEnv,
        getProfileEmailFn: vi.fn().mockResolvedValue('other@gmail.com'),
        sendGmailFn,
      })
    ).rejects.toThrow(/does not match/);
    expect(sendGmailFn).not.toHaveBeenCalled();
  });

  it('aborts when PDF attachment is missing or invalid', async () => {
    const sendGmailFn = vi.fn();
    await expect(
      runGmailSelfTest({
        argv: ['--confirm-self-send'],
        env: validEnv,
        pdfPath: path.resolve(process.cwd(), 'nonexistent_resume.pdf'),
        getProfileEmailFn: vi.fn().mockResolvedValue('arbaazbaig98@gmail.com'),
        sendGmailFn,
      })
    ).rejects.toThrow();
    expect(sendGmailFn).not.toHaveBeenCalled();

    const tmpBad = path.join(os.tmpdir(), `bad-${Date.now()}.pdf`);
    await fs.writeFile(tmpBad, 'NOT A PDF', 'utf8');
    try {
      await expect(
        runGmailSelfTest({
          argv: ['--confirm-self-send'],
          env: validEnv,
          pdfPath: tmpBad,
          getProfileEmailFn: vi.fn().mockResolvedValue('arbaazbaig98@gmail.com'),
          sendGmailFn,
        })
      ).rejects.toThrow(/not a valid PDF/);
    } finally {
      await fs.unlink(tmpBad).catch(() => {});
    }

    // Multi-page PDF rejection check
    expect(() =>
      assertValidOnePagePdf(Buffer.from('%PDF-1.4\n/Type /Page\n/Type /Page\n'))
    ).toThrow(/Expected a 1-page PDF, found 2 pages/);
  });

  it('sends only to authenticated self email, ignores CLI recipient overrides, and makes zero Notion/Telegram calls', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const sendGmailFn = vi.fn().mockResolvedValue({ messageId: 'msg-self-1' });

    const res = await runGmailSelfTest({
      argv: ['--confirm-self-send', '--to', 'recruiter@evil.test', 'other@evil.test'],
      env: validEnv,
      getProfileEmailFn: vi.fn().mockResolvedValue('ArbaazBaig98@gmail.com'),
      sendGmailFn,
    });

    expect(res.sent).toBe(true);
    expect(res.recipient).toBe('arbaazbaig98@gmail.com');
    expect(res.messageId).toBe('msg-self-1');
    expect(res.attachmentName).toBe('Resume (1).pdf');
    expect(res.pdfBytes).toBeGreaterThan(1000);

    expect(sendGmailFn).toHaveBeenCalledTimes(1);
    const callArg = sendGmailFn.mock.calls[0]?.[0];
    expect(callArg.to).toBe('arbaazbaig98@gmail.com');
    expect(callArg.subject).toBe(SELF_TEST_SUBJECT);
    expect(callArg.body).toBe(SELF_TEST_BODY);
    expect(callArg.attachmentName).toBe('Resume (1).pdf');
    expect(callArg.jobAgentId).toMatch(/^self-test-\d+$/);

    // Zero Notion or Telegram HTTP requests
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
