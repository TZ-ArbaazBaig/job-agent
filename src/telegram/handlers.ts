import type { Client } from '@notionhq/client';
import { dispatchTailorWorkflow } from '../github/dispatch.js';
import { getLocalDateAndHour } from '../jobs/summary.js';
import { acquireLock, type RedisLockConfig } from '../locks/redisLock.js';
import { reconcileUncertainSend } from '../mail/reconcile.js';
import {
  isUncertainSendError,
  sendGmailWithAttachment,
} from '../mail/send.js';
import {
  findByShortId,
  saveJdToPageBody,
  updateJob,
} from '../notion/jobsRepo.js';
import { getState, setState } from '../notion/stateRepo.js';
import type { Job } from '../types.js';
import {
  answerCallbackQuery,
  downloadFile,
  editMessageText,
  getFile,
  sendMessage,
} from './bot.js';
import {
  buildCancelJdKeyboard,
  decodeCallbackData,
  formatJobCardText,
} from './cards.js';

export interface TelegramUpdate {
  update_id: number;
  callback_query?: {
    id: string;
    from?: { id?: number };
    message?: {
      message_id: number;
      chat: { id: number };
      text?: string;
    };
    data?: string;
  };
  message?: {
    message_id: number;
    chat: { id: number };
    text?: string;
  };
}

export interface HandlerDeps {
  notion: Client;
  jobsDbId: string;
  stateDbId: string;
  telegramToken: string;
  telegramChatId: string;
  googleClientId: string;
  googleClientSecret: string;
  googleRefreshToken: string;
  githubDispatchToken: string;
  githubRepo: string;
  dailySendCap: number;
  dryRun: boolean;
  timezone?: string;
  now?: Date;
  redis?: RedisLockConfig;
  reconcileFn?: typeof reconcileUncertainSend;
  sendGmailFn?: typeof sendGmailWithAttachment;
  dispatchFn?: typeof dispatchTailorWorkflow;
}

function addDaysIso(base: Date, days: number): string {
  const next = new Date(base.getTime() + days * 24 * 60 * 60 * 1000);
  return next.toISOString().slice(0, 10);
}

async function getSendsToday(
  notion: Client,
  stateDbId: string,
  todayIso: string
): Promise<number> {
  const raw = await getState(notion, stateDbId, 'sends_today');
  if (!raw) return 0;
  try {
    const parsed = JSON.parse(raw) as { date?: string; count?: number };
    if (parsed.date === todayIso && typeof parsed.count === 'number') {
      return parsed.count;
    }
  } catch {
    return 0;
  }
  return 0;
}

async function incrementSendsToday(
  notion: Client,
  stateDbId: string,
  todayIso: string,
  currentCount: number
): Promise<void> {
  await setState(
    notion,
    stateDbId,
    'sends_today',
    JSON.stringify({ date: todayIso, count: currentCount + 1 })
  );
}

async function handleSendAction(
  job: Job,
  deps: HandlerDeps,
  messageId?: number
): Promise<void> {
  if (!job.notionPageId) return;

  const lockAcquired = await acquireLock(
    `job:send:${job.shortId}`,
    120,
    deps.redis
  );
  if (!lockAcquired) {
    console.log(`[handlers] Send lock already held for ${job.shortId}`);
    return;
  }

  let currentJob = job;

  if (currentJob.status === 'Send Uncertain') {
    const reconcile = deps.reconcileFn ?? reconcileUncertainSend;
    const outcome = await reconcile(currentJob, {
      clientId: deps.googleClientId,
      clientSecret: deps.googleClientSecret,
      refreshToken: deps.googleRefreshToken,
    });

    if (outcome === 'sent') {
      const today = new Date().toISOString().slice(0, 10);
      await updateJob(deps.notion, currentJob.notionPageId!, {
        status: 'Applied (Email)',
        appliedDate: today,
        followUpDate: addDaysIso(new Date(), 7),
      });
      await sendMessage(
        deps.telegramToken,
        deps.telegramChatId,
        `Reconciled: email for ${currentJob.title} @ ${currentJob.company} was already sent.`
      );
      return;
    }

    currentJob = { ...currentJob, status: 'Notified' };
  }

  if (currentJob.status !== 'Notified') {
    await sendMessage(
      deps.telegramToken,
      deps.telegramChatId,
      `Cannot send ${currentJob.title}: status is "${currentJob.status}".`
    );
    return;
  }

  if (!currentJob.recruiterEmail || !currentJob.resumeFileId) {
    await sendMessage(
      deps.telegramToken,
      deps.telegramChatId,
      `Cannot send ${currentJob.title}: missing recruiter email or resume PDF.`
    );
    return;
  }

  if (
    !deps.googleClientId.trim() ||
    !deps.googleClientSecret.trim() ||
    !deps.googleRefreshToken.trim()
  ) {
    await sendMessage(
      deps.telegramToken,
      deps.telegramChatId,
      `Cannot send ${currentJob.title}: Gmail OAuth credentials are not configured.`
    );
    return;
  }

  const { dateIso: todayIso } = getLocalDateAndHour(
    deps.now ?? new Date(),
    deps.timezone ?? 'Asia/Kolkata'
  );
  const sendsToday = await getSendsToday(deps.notion, deps.stateDbId, todayIso);
  if (sendsToday >= deps.dailySendCap) {
    await sendMessage(
      deps.telegramToken,
      deps.telegramChatId,
      `Daily send cap (${deps.dailySendCap}) reached. Try again tomorrow.`
    );
    return;
  }

  const attemptIso = new Date().toISOString();
  await updateJob(deps.notion, currentJob.notionPageId!, {
    status: 'Sending',
    sendAttemptedAt: attemptIso,
  });

  let pdfBuffer: Buffer;
  try {
    const fileMeta = await getFile(deps.telegramToken, currentJob.resumeFileId);
    pdfBuffer = await downloadFile(deps.telegramToken, fileMeta.filePath);
  } catch (err) {
    await updateJob(deps.notion, currentJob.notionPageId!, {
      status: 'Notified',
    });
    await sendMessage(
      deps.telegramToken,
      deps.telegramChatId,
      `Failed to download PDF for ${currentJob.title}: ${err instanceof Error ? err.message : err}`
    );
    return;
  }

  if (deps.dryRun) {
    await updateJob(deps.notion, currentJob.notionPageId!, {
      status: 'Notified',
    });
    await sendMessage(
      deps.telegramToken,
      deps.telegramChatId,
      `[DRY_RUN] Would have sent email to ${currentJob.recruiterEmail} for ${currentJob.title} @ ${currentJob.company}.`
    );
    return;
  }

  try {
    const sendFn = deps.sendGmailFn ?? sendGmailWithAttachment;
    await sendFn({
      clientId: deps.googleClientId,
      clientSecret: deps.googleClientSecret,
      refreshToken: deps.googleRefreshToken,
      to: currentJob.recruiterEmail,
      subject:
        currentJob.emailSubject ??
        `Application for ${currentJob.title} - Arbaaz Baig A`,
      body:
        currentJob.emailBody ??
        `Hi Team,\n\nPlease find my tailored resume attached for the ${currentJob.title} role.\n\nBest regards,\nArbaaz Baig A`,
      attachmentBuffer: pdfBuffer,
      attachmentName: currentJob.resumeFileName ?? 'resume.pdf',
      jobAgentId: currentJob.shortId,
    });

    const appliedJob: Job = {
      ...currentJob,
      status: 'Applied (Email)',
      appliedDate: todayIso,
      followUpDate: addDaysIso(new Date(), 7),
    };

    await updateJob(deps.notion, currentJob.notionPageId!, {
      status: 'Applied (Email)',
      appliedDate: appliedJob.appliedDate,
      followUpDate: appliedJob.followUpDate,
    });
    await incrementSendsToday(deps.notion, deps.stateDbId, todayIso, sendsToday);

    if (messageId) {
      await editMessageText(
        deps.telegramToken,
        deps.telegramChatId,
        messageId,
        formatJobCardText(appliedJob)
      );
    }

    await sendMessage(
      deps.telegramToken,
      deps.telegramChatId,
      `Sent application to ${currentJob.recruiterEmail} for ${currentJob.title} @ ${currentJob.company}.`
    );
  } catch (err) {
    if (isUncertainSendError(err)) {
      await updateJob(deps.notion, currentJob.notionPageId!, {
        status: 'Send Uncertain',
      });
      await sendMessage(
        deps.telegramToken,
        deps.telegramChatId,
        `Send status uncertain for ${currentJob.title} (network/5xx). Will reconcile against Gmail Sent before any retry.`
      );
      return;
    }

    await updateJob(deps.notion, currentJob.notionPageId!, {
      status: 'Notified',
    });
    await sendMessage(
      deps.telegramToken,
      deps.telegramChatId,
      `Gmail send failed for ${currentJob.title}: ${err instanceof Error ? err.message : err}`
    );
  }
}

/**
 * Processes an authenticated Telegram update (callback_query or text message).
 */
export async function handleTelegramUpdate(
  update: TelegramUpdate,
  deps: HandlerDeps
): Promise<void> {
  if (update.callback_query) {
    const cb = update.callback_query;
    await answerCallbackQuery(deps.telegramToken, cb.id);

    const parsed = decodeCallbackData(cb.data);
    if (!parsed) return;

    const { action, shortId } = parsed;

    if (action === 'cancel_jd') {
      await setState(deps.notion, deps.stateDbId, 'waiting_jd', '');
      await sendMessage(
        deps.telegramToken,
        deps.telegramChatId,
        'Cancelled waiting for job description.'
      );
      return;
    }

    const job = await findByShortId(deps.notion, deps.jobsDbId, shortId);
    if (!job || !job.notionPageId) {
      await sendMessage(
        deps.telegramToken,
        deps.telegramChatId,
        `Job ${shortId} not found in Notion.`
      );
      return;
    }

    const msgId = cb.message?.message_id;

    if (action === 'skip') {
      const skipped: Job = { ...job, status: 'Skipped' };
      await updateJob(deps.notion, job.notionPageId, { status: 'Skipped' });
      if (msgId) {
        await editMessageText(
          deps.telegramToken,
          deps.telegramChatId,
          msgId,
          formatJobCardText(skipped)
        );
      }
      return;
    }

    if (action === 'applied') {
      const today = new Date().toISOString().slice(0, 10);
      const followUp = addDaysIso(new Date(), 7);
      const applied: Job = {
        ...job,
        status: 'Applied (Portal)',
        appliedDate: today,
        followUpDate: followUp,
      };
      await updateJob(deps.notion, job.notionPageId, {
        status: 'Applied (Portal)',
        appliedDate: today,
        followUpDate: followUp,
      });
      if (msgId) {
        await editMessageText(
          deps.telegramToken,
          deps.telegramChatId,
          msgId,
          formatJobCardText(applied)
        );
      }
      return;
    }

    if (action === 'tailor') {
      await setState(deps.notion, deps.stateDbId, 'waiting_jd', shortId);
      await sendMessage(
        deps.telegramToken,
        deps.telegramChatId,
        `Paste the job description for ${job.title} @ ${job.company}:`,
        { replyMarkup: buildCancelJdKeyboard(shortId) }
      );
      return;
    }

    if (action === 'nolearn') {
      const dispatch = deps.dispatchFn ?? dispatchTailorWorkflow;
      await dispatch({
        repo: deps.githubRepo,
        token: deps.githubDispatchToken,
        shortId,
        mode: 'no_learning',
      });
      await sendMessage(
        deps.telegramToken,
        deps.telegramChatId,
        `Rebuilding resume without learning skills for ${job.title}...`
      );
      return;
    }

    if (action === 'send') {
      await handleSendAction(job, deps, msgId);
    }
    return;
  }

  const text = update.message?.text?.trim();
  if (!text) return;

  const command = text.split(/\s+/)[0]?.split('@')[0]?.toLowerCase() ?? '';

  if (command === '/start') {
    await sendMessage(
      deps.telegramToken,
      deps.telegramChatId,
      [
        'Welcome to AI Job Agent!',
        '',
        'Your bot is online and ready.',
        '',
        "I'll help you discover relevant jobs, evaluate matches, and manage your job applications.",
        '',
        'Send /help to see available commands.',
      ].join('\n')
    );
    return;
  }

  if (command === '/help') {
    await sendMessage(
      deps.telegramToken,
      deps.telegramChatId,
      [
        'Available commands:',
        '/start - Check bot status',
        '/help - Show this help message',
        '',
        'Job card actions:',
        '- Send: Email your tailored PDF resume (when recruiter email & PDF exist)',
        '- Tailor: Paste a job description to generate a tailored PDF resume',
        '- Remove learning skills: Rebuild PDF without learning skills',
        '- Applied: Mark job as Applied (Portal)',
        '- Skip: Mark job as Skipped',
      ].join('\n')
    );
    return;
  }

  const waitingShortId = await getState(
    deps.notion,
    deps.stateDbId,
    'waiting_jd'
  );
  if (!waitingShortId) {
    if (text.startsWith('/')) {
      await sendMessage(
        deps.telegramToken,
        deps.telegramChatId,
        'Unknown command. Send /help to see available commands.'
      );
    }
    return;
  }

  if (text.startsWith('/') || text.length < 100) {
    await sendMessage(
      deps.telegramToken,
      deps.telegramChatId,
      'Please paste the full job description (at least 100 characters), or tap Cancel.',
      { replyMarkup: buildCancelJdKeyboard(waitingShortId) }
    );
    return;
  }

  const job = await findByShortId(deps.notion, deps.jobsDbId, waitingShortId);
  if (!job || !job.notionPageId) {
    await setState(deps.notion, deps.stateDbId, 'waiting_jd', '');
    await sendMessage(
      deps.telegramToken,
      deps.telegramChatId,
      `Could not find job ${waitingShortId} in Notion.`
    );
    return;
  }

  await saveJdToPageBody(deps.notion, job.notionPageId, text);
  await setState(deps.notion, deps.stateDbId, 'waiting_jd', '');

  const dispatch = deps.dispatchFn ?? dispatchTailorWorkflow;
  await dispatch({
    repo: deps.githubRepo,
    token: deps.githubDispatchToken,
    shortId: waitingShortId,
    mode: 'tailor',
  });

  await sendMessage(
    deps.telegramToken,
    deps.telegramChatId,
    `Building your resume for ${job.title} @ ${job.company}, about 1-2 minutes.`
  );
}
