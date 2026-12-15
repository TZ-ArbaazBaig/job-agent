import { google } from 'googleapis';
import type { Client } from '@notionhq/client';
import { listByStatus, updateJob } from '../notion/jobsRepo.js';
import { sendMessage } from '../telegram/bot.js';
import type { Job, JobStatus } from '../types.js';
import { type GmailAuthConfig, reconcileUncertainSend } from './reconcile.js';

export type ReplyClassification = 'Replied' | 'Interview' | 'Rejected';

export interface ReplyMatch {
  messageId: string;
  subject: string;
  snippet: string;
}

export interface RepliesDeps {
  notion: Client;
  jobsDbId: string;
  telegramToken: string;
  telegramChatId: string;
  gmailAuth: GmailAuthConfig;
  now?: Date;
  reconcileFn?: typeof reconcileUncertainSend;
  findReplyFn?: (job: Job, auth: GmailAuthConfig) => Promise<ReplyMatch | null>;
}

const STALE_SENDING_MS = 5 * 60 * 1000;
const NO_RESPONSE_DAYS = 14;

/**
 * Classifies an incoming reply email into Interview, Rejected, or Replied.
 */
export function classifyReplyText(
  subject: string,
  snippet: string
): ReplyClassification {
  const combined = `${subject} ${snippet}`.toLowerCase();
  if (/(interview|schedule|call|assessment|coding round|technical round)/i.test(combined)) {
    return 'Interview';
  }
  if (/(regret|unfortunately|not moving forward|other candidates|not selected)/i.test(combined)) {
    return 'Rejected';
  }
  return 'Replied';
}

/**
 * Reconciles `Send Uncertain` and stale `Sending` (>5 min) jobs against Gmail Sent.
 */
export async function reconcilePendingSends(
  deps: RepliesDeps
): Promise<{ promoted: number; reset: number }> {
  const now = deps.now ?? new Date();
  const reconcile = deps.reconcileFn ?? reconcileUncertainSend;

  const uncertain = await listByStatus(
    deps.notion,
    deps.jobsDbId,
    'Send Uncertain'
  );
  const sending = await listByStatus(deps.notion, deps.jobsDbId, 'Sending');

  const staleSending = sending.filter((job) => {
    if (!job.sendAttemptedAt) return true;
    return now.getTime() - new Date(job.sendAttemptedAt).getTime() > STALE_SENDING_MS;
  });

  let promoted = 0;
  let reset = 0;

  for (const job of [...uncertain, ...staleSending]) {
    if (!job.notionPageId) continue;
    const outcome = await reconcile(job, deps.gmailAuth);
    if (outcome === 'sent') {
      const today = now.toISOString().slice(0, 10);
      const followUp = new Date(now.getTime() + 7 * 86_400_000)
        .toISOString()
        .slice(0, 10);
      await updateJob(deps.notion, job.notionPageId, {
        status: 'Applied (Email)',
        appliedDate: today,
        followUpDate: followUp,
      });
      await sendMessage(
        deps.telegramToken,
        deps.telegramChatId,
        `Reconciled: ${job.title} @ ${job.company} was sent (moved to Applied (Email)).`
      );
      promoted += 1;
    } else {
      await updateJob(deps.notion, job.notionPageId, {
        status: 'Notified',
      });
      reset += 1;
    }
  }

  return { promoted, reset };
}

async function defaultFindReply(
  job: Job,
  auth: GmailAuthConfig
): Promise<ReplyMatch | null> {
  const oauth2 = new google.auth.OAuth2(auth.clientId, auth.clientSecret);
  oauth2.setCredentials({ refresh_token: auth.refreshToken });
  const gmail = google.gmail({ version: 'v1', auth: oauth2 });

  const qParts = ['in:inbox', '-from:me'];
  if (job.recruiterEmail) {
    qParts.push(`from:${job.recruiterEmail}`);
  } else {
    qParts.push(`"${job.company.replace(/"/g, '')}"`);
  }

  if (job.appliedDate) {
    const epoch = Math.floor(new Date(job.appliedDate).getTime() / 1000);
    if (Number.isFinite(epoch) && epoch > 0) {
      qParts.push(`after:${epoch}`);
    }
  }

  const listRes = await gmail.users.messages.list({
    userId: 'me',
    q: qParts.join(' '),
    maxResults: 3,
  });

  const first = listRes.data.messages?.[0];
  if (!first?.id) return null;

  const full = await gmail.users.messages.get({
    userId: 'me',
    id: first.id,
    format: 'metadata',
    metadataHeaders: ['Subject'],
  });

  const subject =
    full.data.payload?.headers?.find(
      (h) => h.name?.toLowerCase() === 'subject'
    )?.value ?? '(No subject)';

  return {
    messageId: first.id,
    subject,
    snippet: full.data.snippet ?? '',
  };
}

/**
 * Checks Gmail for replies on applied jobs, updates statuses, marks 14-day No Response,
 * and sends due follow-up reminders.
 */
export async function checkRepliesAndFollowUps(
  deps: RepliesDeps
): Promise<{ replies: number; noResponse: number; followUps: number }> {
  const now = deps.now ?? new Date();
  const todayIso = now.toISOString().slice(0, 10);
  const findReply = deps.findReplyFn ?? defaultFindReply;

  const emailApplied = await listByStatus(
    deps.notion,
    deps.jobsDbId,
    'Applied (Email)'
  );
  const portalApplied = await listByStatus(
    deps.notion,
    deps.jobsDbId,
    'Applied (Portal)'
  );

  let replies = 0;
  let noResponse = 0;
  let followUps = 0;

  for (const job of [...emailApplied, ...portalApplied]) {
    if (!job.notionPageId) continue;

    const reply = await findReply(job, deps.gmailAuth);
    if (reply) {
      const nextStatus: JobStatus = classifyReplyText(
        reply.subject,
        reply.snippet
      );
      await updateJob(deps.notion, job.notionPageId, { status: nextStatus });
      const gmailLink = `https://mail.google.com/mail/u/0/#inbox/${reply.messageId}`;
      await sendMessage(
        deps.telegramToken,
        deps.telegramChatId,
        `${nextStatus}: ${job.title} @ ${job.company}\nSubject: ${reply.subject}\n${gmailLink}`
      );
      replies += 1;
      continue;
    }

    if (job.appliedDate) {
      const daysSince = Math.floor(
        (now.getTime() - new Date(job.appliedDate).getTime()) / 86_400_000
      );
      if (daysSince >= NO_RESPONSE_DAYS) {
        await updateJob(deps.notion, job.notionPageId, {
          status: 'No Response',
        });
        noResponse += 1;
        continue;
      }
    }

    if (job.followUpDate === todayIso) {
      await sendMessage(
        deps.telegramToken,
        deps.telegramChatId,
        `Follow-up due today: ${job.title} @ ${job.company} (${job.canonicalUrl || job.url})`
      );
      followUps += 1;
    }
  }

  return { replies, noResponse, followUps };
}
