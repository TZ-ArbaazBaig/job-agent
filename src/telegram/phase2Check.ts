import { loadConfig } from '../config.js';
import { sendMessage } from './bot.js';
import { buildJobCardButtons, formatJobCardText } from './cards.js';
import type { Job } from '../types.js';

async function main(): Promise<void> {
  const cfg = loadConfig('phase1');
  if (!cfg.TELEGRAM_BOT_TOKEN || !cfg.TELEGRAM_CHAT_ID) {
    throw new Error('TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID are required');
  }

  const baseJob: Job = {
    id: 'b'.repeat(40),
    shortId: 'b'.repeat(12),
    canonicalUrl: 'https://example.com/jobs/phase2-test',
    title: 'Full Stack Engineer (Phase 2 Test)',
    company: 'Demo Labs',
    location: 'Chennai',
    source: 'linkedin',
    url: 'https://example.com/jobs/phase2-test',
    description: null,
    recruiterEmail: null,
    score: 86,
    scoreReason: 'Strong React + Node.js match (title-only score)',
    status: 'Notified',
    sendAttemptedAt: null,
    learningUsed: [],
    resumeFileId: null,
    resumeFileName: null,
    emailSubject: null,
    emailBody: null,
    notionPageId: null,
  };

  // Case 1: No JD yet -> Tailor + Applied + Skip
  await sendMessage(
    cfg.TELEGRAM_BOT_TOKEN,
    cfg.TELEGRAM_CHAT_ID,
    formatJobCardText(baseJob),
    { replyMarkup: buildJobCardButtons(baseJob) }
  );

  // Case 2: Has JD, PDF, recruiter email, and learning skills -> Send + Remove learning skills + Applied + Skip
  const fullJob: Job = {
    ...baseJob,
    shortId: 'c'.repeat(12),
    description: 'Full JD present',
    recruiterEmail: 'hiring@demolabs.test',
    resumeFileId: 'fake_file_id_for_card_test',
    learningUsed: ['Docker', 'Redis'],
    emailSubject: 'Application for Full Stack Engineer — Arbaaz',
    emailBody: 'Hi team, sharing my tailored resume for the Full Stack Engineer role.',
  };

  await sendMessage(
    cfg.TELEGRAM_BOT_TOKEN,
    cfg.TELEGRAM_CHAT_ID,
    formatJobCardText(fullJob),
    { replyMarkup: buildJobCardButtons(fullJob) }
  );

  console.log('[phase2] Sent 2 test cards to Telegram');
}

main().catch((err) => {
  console.error('[phase2] Test card failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
