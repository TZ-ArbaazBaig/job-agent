import { google } from 'googleapis';
import type { Job } from '../types.js';

export interface GmailAuthConfig {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
}

/**
 * Checks Gmail Sent (`in:sent`) to verify whether an uncertain send was actually delivered.
 * Matches recipient + subject/X-Job-Agent-Id after `sendAttemptedAt`.
 */
export async function reconcileUncertainSend(
  job: Job,
  auth: GmailAuthConfig
): Promise<'sent' | 'not_sent'> {
  if (!job.recruiterEmail) return 'not_sent';

  const oauth2 = new google.auth.OAuth2(auth.clientId, auth.clientSecret);
  oauth2.setCredentials({ refresh_token: auth.refreshToken });
  const gmail = google.gmail({ version: 'v1', auth: oauth2 });

  const qParts = [`in:sent`, `to:${job.recruiterEmail}`];
  if (job.sendAttemptedAt) {
    const epochSeconds = Math.floor(new Date(job.sendAttemptedAt).getTime() / 1000) - 60;
    if (Number.isFinite(epochSeconds) && epochSeconds > 0) {
      qParts.push(`after:${epochSeconds}`);
    }
  }

  const listRes = await gmail.users.messages.list({
    userId: 'me',
    q: qParts.join(' '),
    maxResults: 10,
  });

  const messages = listRes.data.messages ?? [];
  for (const msg of messages) {
    if (!msg.id) continue;
    const full = await gmail.users.messages.get({
      userId: 'me',
      id: msg.id,
      format: 'metadata',
      metadataHeaders: ['X-Job-Agent-Id', 'Subject'],
    });

    const headers = full.data.payload?.headers ?? [];
    const agentHeader = headers.find(
      (h) => h.name?.toLowerCase() === 'x-job-agent-id'
    )?.value;
    const subjectHeader = headers.find(
      (h) => h.name?.toLowerCase() === 'subject'
    )?.value;

    if (
      agentHeader === job.shortId ||
      (job.emailSubject && subjectHeader === job.emailSubject)
    ) {
      return 'sent';
    }
  }

  return 'not_sent';
}
