import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import { google } from 'googleapis';
import { z } from 'zod';
import { countPdfPages } from '../resume/compile.js';
import { sendGmailWithAttachment, type SendGmailInput } from './send.js';

export const SELF_TEST_SUBJECT =
  '[Job Agent Self-Test] Gmail OAuth & PDF Attachment Check';

export const SELF_TEST_BODY = [
  'This is a controlled self-test of the Job Agent Gmail integration.',
  '',
  'Gmail OAuth authentication, message delivery and PDF attachment handling are being verified.',
  '',
  'No recruiter application was submitted.',
].join('\n');

const GmailCredsSchema = z.object({
  GOOGLE_CLIENT_ID: z.string().trim().min(1, 'GOOGLE_CLIENT_ID is required'),
  GOOGLE_CLIENT_SECRET: z
    .string()
    .trim()
    .min(1, 'GOOGLE_CLIENT_SECRET is required'),
  GOOGLE_REFRESH_TOKEN: z
    .string()
    .trim()
    .min(1, 'GOOGLE_REFRESH_TOKEN is required'),
});

export interface SelfTestDeps {
  argv?: string[];
  env?: Record<string, string | undefined>;
  profilePath?: string;
  pdfPath?: string;
  getProfileEmailFn?: (creds: {
    clientId: string;
    clientSecret: string;
    refreshToken: string;
  }) => Promise<string>;
  sendGmailFn?: (
    input: SendGmailInput
  ) => Promise<{ messageId: string; threadId?: string | null }>;
}

export interface SelfTestResult {
  sent: boolean;
  recipient: string;
  messageId?: string;
  attachmentName: string;
  pdfBytes: number;
}

async function fetchAuthenticatedGmailAddress(creds: {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
}): Promise<string> {
  const oauth2 = new google.auth.OAuth2(creds.clientId, creds.clientSecret);
  oauth2.setCredentials({ refresh_token: creds.refreshToken });

  const gmail = google.gmail({ version: 'v1', auth: oauth2 });
  const profile = await gmail.users.getProfile({ userId: 'me' });
  const email = profile.data.emailAddress?.trim();
  if (!email) {
    throw new Error('Gmail getProfile did not return an emailAddress');
  }
  return email;
}

/**
 * Validates that a buffer is a non-empty, valid 1-page PDF.
 */
export function assertValidOnePagePdf(pdfBuffer: Buffer): void {
  if (pdfBuffer.length < 5 || pdfBuffer.subarray(0, 5).toString('ascii') !== '%PDF-') {
    throw new Error('Attachment is not a valid PDF file (missing %PDF- header)');
  }
  const pages = countPdfPages(pdfBuffer);
  if (pages !== 1) {
    throw new Error(`Expected a 1-page PDF, found ${pages} pages`);
  }
}

/**
 * Isolated Gmail self-test.
 * - Requires explicit `--confirm-self-send` CLI flag.
 * - Never accesses Notion or Telegram, and never accepts arbitrary recipients.
 * - Only sends to the authenticated Gmail address matching master_profile.json contact.email.
 */
export async function runGmailSelfTest(
  deps: SelfTestDeps = {}
): Promise<SelfTestResult> {
  const argv = deps.argv ?? process.argv.slice(2);
  if (!argv.includes('--confirm-self-send')) {
    throw new Error(
      'Self-test disabled: pass --confirm-self-send to explicitly authorize sending a test email to yourself'
    );
  }

  const envSource = deps.env ?? process.env;
  if (envSource === process.env) {
    dotenv.config();
  }

  const parsedCreds = GmailCredsSchema.safeParse(envSource);
  if (!parsedCreds.success) {
    const issues = parsedCreds.error.issues
      .map((i) => `${i.path.join('.') || 'env'}: ${i.message}`)
      .join('; ');
    throw new Error(`Missing Gmail credentials: ${issues}`);
  }

  const creds = {
    clientId: parsedCreds.data.GOOGLE_CLIENT_ID,
    clientSecret: parsedCreds.data.GOOGLE_CLIENT_SECRET,
    refreshToken: parsedCreds.data.GOOGLE_REFRESH_TOKEN,
  };

  const profilePath =
    deps.profilePath ?? path.resolve(process.cwd(), 'data/master_profile.json');
  const profileRaw = await fs.readFile(profilePath, 'utf8');
  const profileJson = JSON.parse(profileRaw) as {
    contact?: { email?: string };
  };
  const profileEmail = profileJson.contact?.email?.trim().toLowerCase();
  if (!profileEmail) {
    throw new Error('data/master_profile.json is missing contact.email');
  }

  const getEmail = deps.getProfileEmailFn ?? fetchAuthenticatedGmailAddress;
  const authenticatedEmail = (await getEmail(creds)).trim().toLowerCase();
  if (!authenticatedEmail || authenticatedEmail !== profileEmail) {
    throw new Error(
      'Authenticated Gmail address does not match data/master_profile.json contact.email; refusing to send'
    );
  }

  const pdfPath = deps.pdfPath ?? path.resolve(process.cwd(), 'Resume (1).pdf');
  const pdfBuffer = await fs.readFile(pdfPath);
  assertValidOnePagePdf(pdfBuffer);

  const attachmentName = path.basename(pdfPath);
  const sendFn = deps.sendGmailFn ?? sendGmailWithAttachment;
  const res = await sendFn({
    clientId: creds.clientId,
    clientSecret: creds.clientSecret,
    refreshToken: creds.refreshToken,
    to: authenticatedEmail,
    subject: SELF_TEST_SUBJECT,
    body: SELF_TEST_BODY,
    attachmentBuffer: pdfBuffer,
    attachmentName,
    jobAgentId: `self-test-${Date.now()}`,
  });

  return {
    sent: true,
    recipient: authenticatedEmail,
    messageId: res.messageId,
    attachmentName,
    pdfBytes: pdfBuffer.length,
  };
}

if (
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
) {
  runGmailSelfTest()
    .then((res) => {
      console.log(
        `[mail:self-test] Sent self-test email (messageId=${res.messageId ?? 'unknown'}, attachment=${res.attachmentName}, bytes=${res.pdfBytes})`
      );
    })
    .catch((err) => {
      console.error(
        `[mail:self-test] Aborted:`,
        err instanceof Error ? err.message : err
      );
      process.exitCode = 1;
    });
}
