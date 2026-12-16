import { google } from 'googleapis';

export interface SendGmailInput {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  to: string;
  subject: string;
  body: string;
  attachmentBuffer: Buffer;
  attachmentName: string;
  jobAgentId: string;
}

const STRICT_EMAIL_REGEX =
  /^[^\s@<>(),;:"\\]+@[^\s@<>(),;:"\\]+\.[^\s@<>(),;:"\\]{2,}$/;

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function stripControlChars(value: string, replaceWith = ''): string {
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      out += replaceWith;
    } else {
      out += value[i];
    }
  }
  return out;
}

function sanitizeAttachmentFilename(name: string): string {
  const noCtrl = stripControlChars(name, '_');
  const cleaned = noCtrl.replace(/["\\/;]+/g, '_').trim();
  return cleaned || 'resume.pdf';
}

/**
 * Builds a base64url-encoded MIME email with a PDF attachment and X-Job-Agent-Id header.
 */
export function buildRawMimeEmail(input: Omit<SendGmailInput, 'clientId' | 'clientSecret' | 'refreshToken'>): string {
  if (hasControlChars(input.to)) {
    throw new Error('Invalid recipient email: control characters not allowed');
  }
  const cleanTo = input.to.trim();
  if (!STRICT_EMAIL_REGEX.test(cleanTo)) {
    throw new Error(`Invalid recipient email address: ${cleanTo}`);
  }

  const cleanJobAgentId = stripControlChars(input.jobAgentId, '').trim();
  const boundary = `job_agent_${cleanJobAgentId}_${Date.now()}`;
  const cleanSubject = stripControlChars(input.subject, ' ').replace(/\s+/g, ' ').trim();
  const safeFilename = sanitizeAttachmentFilename(input.attachmentName);
  const base64Pdf = input.attachmentBuffer.toString('base64');

  const lines = [
    `To: ${cleanTo}`,
    `Subject: ${cleanSubject}`,
    `X-Job-Agent-Id: ${cleanJobAgentId}`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: 7bit',
    '',
    input.body,
    '',
    `--${boundary}`,
    `Content-Type: application/pdf; name="${safeFilename}"`,
    'Content-Transfer-Encoding: base64',
    `Content-Disposition: attachment; filename="${safeFilename}"`,
    '',
    base64Pdf,
    `--${boundary}--`,
  ];

  return Buffer.from(lines.join('\r\n'), 'utf8').toString('base64url');
}

/**
 * Returns true if an error might have occurred after Gmail accepted the message (timeout / 5xx / network).
 */
export function isUncertainSendError(err: unknown): boolean {
  const status = (err as { code?: number; status?: number })?.code ??
    (err as { status?: number })?.status;
  if (typeof status === 'number' && status >= 500) return true;

  const msg = err instanceof Error ? err.message : String(err);
  return /(timeout|ETIMEDOUT|ECONNRESET|ENOTFOUND|socket hang up|5\d\d|fetch failed)/i.test(
    msg
  );
}

/**
 * Sends an email with PDF attachment via Gmail API.
 */
export async function sendGmailWithAttachment(
  input: SendGmailInput
): Promise<{ messageId: string; threadId?: string | null }> {
  const oauth2 = new google.auth.OAuth2(input.clientId, input.clientSecret);
  oauth2.setCredentials({ refresh_token: input.refreshToken });

  const gmail = google.gmail({ version: 'v1', auth: oauth2 });
  const raw = buildRawMimeEmail(input);

  const res = await gmail.users.messages.send({
    userId: 'me',
    requestBody: { raw },
  });

  if (!res.data.id) {
    throw new Error('Gmail send returned no message id');
  }

  return {
    messageId: res.data.id,
    threadId: res.data.threadId,
  };
}
