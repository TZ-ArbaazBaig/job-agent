import type { Job } from '../types.js';
import type { InlineKeyboardButton, InlineKeyboardMarkup } from './bot.js';

export type CallbackAction =
  | 'send'
  | 'skip'
  | 'applied'
  | 'tailor'
  | 'nolearn'
  | 'cancel_jd';

const VALID_ACTIONS = new Set<CallbackAction>([
  'send',
  'skip',
  'applied',
  'tailor',
  'nolearn',
  'cancel_jd',
]);

const MAX_CALLBACK_BYTES = 64;
const MAX_MESSAGE_CHARS = 4000;

/**
 * Encodes a Telegram callback payload in `action:shortId` format (max 64 bytes).
 */
export function encodeCallbackData(
  action: CallbackAction,
  shortId: string
): string {
  const cleanId = shortId.trim();
  if (!cleanId) {
    throw new Error('shortId cannot be empty');
  }
  const encoded = `${action}:${cleanId}`;
  if (Buffer.byteLength(encoded, 'utf8') > MAX_CALLBACK_BYTES) {
    throw new Error(
      `Callback data exceeds ${MAX_CALLBACK_BYTES} bytes: ${encoded}`
    );
  }
  return encoded;
}

/**
 * Parses and validates `action:shortId` callback data from Telegram.
 */
export function decodeCallbackData(
  data: string | undefined
): { action: CallbackAction; shortId: string } | null {
  if (!data) return null;
  const idx = data.indexOf(':');
  if (idx <= 0 || idx === data.length - 1) return null;

  const action = data.slice(0, idx) as CallbackAction;
  const shortId = data.slice(idx + 1).trim();
  if (!VALID_ACTIONS.has(action) || !shortId) return null;

  return { action, shortId };
}

/**
 * Builds inline buttons enforcing SPEC.md Phase 2 visibility rules:
 * - Send: only if recruiterEmail and resumeFileId exist
 * - Tailor: only if no JD exists yet
 * - Remove learning skills: only if learning skills were used
 * - Applied and Skip: always
 */
export function buildJobCardButtons(job: Job): InlineKeyboardMarkup {
  const rows: InlineKeyboardButton[][] = [];
  const primaryRow: InlineKeyboardButton[] = [];

  if (job.recruiterEmail && job.resumeFileId) {
    primaryRow.push({
      text: 'Send',
      callback_data: encodeCallbackData('send', job.shortId),
    });
  }

  if (!job.description) {
    primaryRow.push({
      text: 'Tailor',
      callback_data: encodeCallbackData('tailor', job.shortId),
    });
  }

  if (primaryRow.length > 0) {
    rows.push(primaryRow);
  }

  if (job.learningUsed.length > 0) {
    rows.push([
      {
        text: 'Remove learning skills',
        callback_data: encodeCallbackData('nolearn', job.shortId),
      },
    ]);
  }

  rows.push([
    {
      text: 'Applied',
      callback_data: encodeCallbackData('applied', job.shortId),
    },
    {
      text: 'Skip',
      callback_data: encodeCallbackData('skip', job.shortId),
    },
  ]);

  return { inline_keyboard: rows };
}

/**
 * Inline keyboard with a Cancel button while waiting for a pasted JD.
 */
export function buildCancelJdKeyboard(shortId: string): InlineKeyboardMarkup {
  return {
    inline_keyboard: [
      [
        {
          text: 'Cancel',
          callback_data: encodeCallbackData('cancel_jd', shortId),
        },
      ],
    ],
  };
}

/**
 * Formats the Telegram job card text including learning-skill disclosure and email draft preview.
 */
export function formatJobCardText(job: Job): string {
  const lines: string[] = [
    `${job.title} — ${job.company}`,
    `Location: ${job.location || 'Not specified'} | Source: ${job.source}`,
    `Status: ${job.status}`,
  ];

  if (job.score !== null) {
    const reason = job.scoreReason ? ` (${job.scoreReason})` : '';
    lines.push(`Match Score: ${job.score}/100${reason}`);
  }

  if (job.recruiterEmail) {
    lines.push(`Recruiter: ${job.recruiterEmail}`);
  }

  if (job.learningUsed.length > 0) {
    lines.push(`Learning skills added: ${job.learningUsed.join(', ')}`);
  }

  if (job.canonicalUrl || job.url) {
    lines.push(`Link: ${job.canonicalUrl || job.url}`);
  }

  if (job.emailSubject || job.emailBody) {
    lines.push('');
    lines.push('--- Email Draft ---');
    if (job.emailSubject) {
      lines.push(`Subject: ${job.emailSubject}`);
    }
    if (job.emailBody) {
      lines.push(job.emailBody);
    }
  }

  const fullText = lines.join('\n');
  if (fullText.length <= MAX_MESSAGE_CHARS) {
    return fullText;
  }
  return `${fullText.slice(0, MAX_MESSAGE_CHARS - 3)}...`;
}
