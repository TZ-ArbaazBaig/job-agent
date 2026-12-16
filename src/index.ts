import fs from 'node:fs/promises';
import path from 'node:path';
import type { Client } from '@notionhq/client';
import { computeVerifiedExperienceYears } from './ai/emailDraft.js';
import { createGeminiCaller, type GeminiRawCaller } from './ai/gemini.js';
import {
  type CompactProfile,
  scoreAndSaveJobs,
  type ScoreRunSummary,
} from './ai/score.js';
import type { MasterProfile } from './ai/tailor.js';
import { loadConfig } from './config.js';
import {
  fetchAndDedupeJobs,
  type FetchAndDedupeResult,
  type NamedJobSource,
  notifyScoredJobs,
  type NotifyPipelineResult,
} from './jobs/pipeline.js';
import { sendDailySummaryIfDue } from './jobs/summary.js';
import type { GmailAuthConfig } from './mail/reconcile.js';
import {
  checkRepliesAndFollowUps,
  reconcilePendingSends,
} from './mail/replies.js';
import { createNotionClient } from './notion/client.js';
import { fetchAdzunaJobs, type SearchConfig } from './sources/adzuna.js';
import { fetchGmailAlertJobs } from './sources/gmailAlerts.js';
import { fetchJobicyJobs } from './sources/jobicy.js';
import { fetchJoobleJobs } from './sources/jooble.js';
import { fetchRemotiveJobsWithDailyCap } from './sources/remotive.js';
import { sendMessage } from './telegram/bot.js';
import type { Job } from './types.js';

export interface ScheduledPipelineDeps {
  notion: Client;
  jobsDbId: string;
  stateDbId: string;
  telegramToken: string;
  telegramChatId: string;
  gmailAuth: GmailAuthConfig;
  geminiCaller: GeminiRawCaller;
  profile: MasterProfile;
  template: string;
  searchConfig: SearchConfig;
  sources: NamedJobSource[];
  minScore: number;
  maxLearningSkills: number;
  maxTailorPerRun: number;
  dedupeWindowDays: number;
  timezone: string;
  reconcileStep?: () => Promise<{ promoted: number; reset: number }>;
  fetchStep?: () => Promise<FetchAndDedupeResult>;
  scoreStep?: (jobs: Job[]) => Promise<ScoreRunSummary>;
  notifyStep?: (jobs: Job[]) => Promise<NotifyPipelineResult>;
  repliesStep?: () => Promise<{
    replies: number;
    noResponse: number;
    followUps: number;
  }>;
  summaryStep?: () => Promise<boolean>;
  notifyError?: (step: string, message: string) => Promise<void>;
}

async function runStepSafely<T>(
  stepName: string,
  fn: () => Promise<T>,
  fallback: T,
  notifyError: (step: string, message: string) => Promise<void>,
  failedSteps: string[]
): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    failedSteps.push(stepName);
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[scheduled] Step "${stepName}" failed: ${msg}`);
    try {
      await notifyError(stepName, msg);
    } catch (tgErr) {
      console.error(
        '[scheduled] Failed to report error to Telegram:',
        tgErr instanceof Error ? tgErr.message : tgErr
      );
    }
    return fallback;
  }
}

function toCompactProfile(profile: MasterProfile): CompactProfile {
  return {
    name: profile.name,
    location: profile.contact.location,
    experienceYears: computeVerifiedExperienceYears(profile),
    coreSkills: profile.skills.core,
    learningSkills: profile.skills.learning.map((l) => l.name),
    summary: profile.summaries[0]?.text ?? '',
  };
}

/**
 * Executes the 6-step scheduled run order from SPEC.md section 10:
 * 1. Reconcile any Send Uncertain / stale Sending jobs
 * 2. Fetch jobs & 2-step dedupe
 * 3. Pre-filter and score with Gemini
 * 4. Tailor (up to MAX_TAILOR_PER_RUN) and notify
 * 5. Check replies and follow-ups
 * 6. Daily summary if due
 */
export async function runScheduledPipeline(
  deps: ScheduledPipelineDeps
): Promise<{ failedSteps: string[] }> {
  const failedSteps: string[] = [];
  const notifyError =
    deps.notifyError ??
    (async (step: string, message: string) => {
      await sendMessage(
        deps.telegramToken,
        deps.telegramChatId,
        `Job Agent step "${step}" failed: ${message.slice(0, 300)}`
      );
    });

  // 1. Reconcile uncertain sends
  const reconciled = await runStepSafely(
    'reconcile',
    () =>
      deps.reconcileStep
        ? deps.reconcileStep()
        : reconcilePendingSends({
            notion: deps.notion,
            jobsDbId: deps.jobsDbId,
            telegramToken: deps.telegramToken,
            telegramChatId: deps.telegramChatId,
            gmailAuth: deps.gmailAuth,
          }),
    { promoted: 0, reset: 0 },
    notifyError,
    failedSteps
  );
  console.log(
    `[scheduled] 1/6 Reconcile: promoted=${reconciled.promoted}, reset=${reconciled.reset}`
  );

  // 2. Fetch & dedupe jobs
  const fetched = await runStepSafely(
    'fetch',
    () =>
      deps.fetchStep
        ? deps.fetchStep()
        : fetchAndDedupeJobs(
            deps.sources,
            deps.notion,
            deps.jobsDbId,
            deps.dedupeWindowDays
          ),
    { jobs: [], sourceErrors: [], duplicatesDropped: 0 },
    notifyError,
    failedSteps
  );
  console.log(
    `[scheduled] 2/6 Fetch: fresh=${fetched.jobs.length}, dropped=${fetched.duplicatesDropped}, sourceErrors=${fetched.sourceErrors.length}`
  );

  // 3. Pre-filter & score
  const scored = await runStepSafely(
    'score',
    () =>
      deps.scoreStep
        ? deps.scoreStep(fetched.jobs)
        : scoreAndSaveJobs(
            fetched.jobs,
            toCompactProfile(deps.profile),
            deps.searchConfig,
            deps.geminiCaller,
            deps.notion,
            deps.jobsDbId,
            { minScore: deps.minScore }
          ),
    { passed: [], skipped: [], failedBatches: 0, cappedDropped: 0 },
    notifyError,
    failedSteps
  );
  console.log(
    `[scheduled] 3/6 Score: passed=${scored.passed.length}, skipped=${scored.skipped.length}, failedBatches=${scored.failedBatches}`
  );

  // 4. Tailor & notify
  const notified = await runStepSafely(
    'notify',
    () =>
      deps.notifyStep
        ? deps.notifyStep(scored.passed)
        : notifyScoredJobs(scored.passed, {
            notion: deps.notion,
            jobsDbId: deps.jobsDbId,
            telegramToken: deps.telegramToken,
            telegramChatId: deps.telegramChatId,
            geminiCaller: deps.geminiCaller,
            profile: deps.profile,
            template: deps.template,
            maxLearningSkills: deps.maxLearningSkills,
            maxTailorPerRun: deps.maxTailorPerRun,
            minScore: deps.minScore,
          }),
    { notified: 0, tailored: 0, tailorOnly: 0, failed: 0 },
    notifyError,
    failedSteps
  );
  const notifyFailed = notified.failed ?? 0;
  if (notifyFailed > 0 && !failedSteps.includes('notify')) {
    failedSteps.push('notify');
    try {
      await notifyError(
        'notify',
        `${notifyFailed} job notification(s) failed (succeeded=${notified.notified})`
      );
    } catch (tgErr) {
      console.error(
        '[scheduled] Failed to report partial notify failure to Telegram:',
        tgErr instanceof Error ? tgErr.message : tgErr
      );
    }
  }
  console.log(
    `[scheduled] 4/6 Notify: notified=${notified.notified}, tailored=${notified.tailored}, tailorOnly=${notified.tailorOnly}, failed=${notifyFailed}`
  );

  // 5. Check replies & follow-ups
  const replies = await runStepSafely(
    'replies',
    () =>
      deps.repliesStep
        ? deps.repliesStep()
        : checkRepliesAndFollowUps({
            notion: deps.notion,
            jobsDbId: deps.jobsDbId,
            telegramToken: deps.telegramToken,
            telegramChatId: deps.telegramChatId,
            gmailAuth: deps.gmailAuth,
          }),
    { replies: 0, noResponse: 0, followUps: 0 },
    notifyError,
    failedSteps
  );
  console.log(
    `[scheduled] 5/6 Replies: replies=${replies.replies}, noResponse=${replies.noResponse}, followUps=${replies.followUps}`
  );

  // 6. Daily summary
  const summarySent = await runStepSafely(
    'summary',
    () =>
      deps.summaryStep
        ? deps.summaryStep()
        : sendDailySummaryIfDue({
            notion: deps.notion,
            jobsDbId: deps.jobsDbId,
            stateDbId: deps.stateDbId,
            telegramToken: deps.telegramToken,
            telegramChatId: deps.telegramChatId,
            timezone: deps.timezone,
          }),
    false,
    notifyError,
    failedSteps
  );
  console.log(`[scheduled] 6/6 Summary: sent=${summarySent}`);

  return { failedSteps };
}

async function main(): Promise<void> {
  const cfg = loadConfig('actions');
  console.log(
    `[scheduled] Starting run (DRY_RUN=${cfg.DRY_RUN}, TIMEZONE=${cfg.TIMEZONE})`
  );

  const notion = createNotionClient(cfg.NOTION_TOKEN);
  const [profileRaw, template, searchRaw] = await Promise.all([
    fs.readFile(path.resolve(process.cwd(), 'data/master_profile.json'), 'utf8'),
    fs.readFile(path.resolve(process.cwd(), 'data/resume_template.tex'), 'utf8'),
    fs.readFile(path.resolve(process.cwd(), 'data/search_config.json'), 'utf8'),
  ]);

  const profile = JSON.parse(profileRaw) as MasterProfile;
  const searchConfig = JSON.parse(searchRaw) as SearchConfig;
  const geminiCaller = createGeminiCaller(cfg.GEMINI_API_KEY!, cfg.GEMINI_MODEL);

  const gmailAuth: GmailAuthConfig = {
    clientId: cfg.GOOGLE_CLIENT_ID!,
    clientSecret: cfg.GOOGLE_CLIENT_SECRET!,
    refreshToken: cfg.GOOGLE_REFRESH_TOKEN!,
  };

  const sources: NamedJobSource[] = [
    {
      name: 'gmailAlerts',
      fetch: () =>
        fetchGmailAlertJobs({
          ...gmailAuth,
          notion,
          stateDbId: cfg.NOTION_STATE_DB_ID,
          telegramToken: cfg.TELEGRAM_BOT_TOKEN,
          telegramChatId: cfg.TELEGRAM_CHAT_ID,
        }),
    },
    {
      name: 'jooble',
      fetch: () =>
        fetchJoobleJobs(
          {
            defaultKey: cfg.JOOBLE_API_KEY,
            inKey: cfg.JOOBLE_IN_API_KEY,
            aeKey: cfg.JOOBLE_AE_API_KEY,
          },
          searchConfig
        ),
    },
    {
      name: 'remotive',
      fetch: () =>
        fetchRemotiveJobsWithDailyCap({
          notion,
          stateDbId: cfg.NOTION_STATE_DB_ID,
          timezone: cfg.TIMEZONE,
          limit: 25,
        }),
    },
    {
      name: 'jobicy',
      fetch: () => fetchJobicyJobs(20),
    },
  ];

  if (
    searchConfig.enableAdzuna !== false &&
    cfg.ADZUNA_APP_ID &&
    cfg.ADZUNA_APP_KEY
  ) {
    sources.push({
      name: 'adzuna',
      fetch: () =>
        fetchAdzunaJobs(cfg.ADZUNA_APP_ID!, cfg.ADZUNA_APP_KEY!, searchConfig),
    });
  } else {
    console.log('[scheduled] Adzuna source disabled or credentials absent; using Gmail alerts + Jooble');
  }

  const result = await runScheduledPipeline({
    notion,
    jobsDbId: cfg.NOTION_JOBS_DB_ID,
    stateDbId: cfg.NOTION_STATE_DB_ID,
    telegramToken: cfg.TELEGRAM_BOT_TOKEN!,
    telegramChatId: cfg.TELEGRAM_CHAT_ID!,
    gmailAuth,
    geminiCaller,
    profile,
    template,
    searchConfig,
    sources,
    minScore: cfg.MIN_SCORE,
    maxLearningSkills: cfg.MAX_LEARNING_SKILLS,
    maxTailorPerRun: cfg.MAX_TAILOR_PER_RUN,
    dedupeWindowDays: cfg.DEDUPE_WINDOW_DAYS,
    timezone: cfg.TIMEZONE,
  });

  if (result.failedSteps.length > 0) {
    console.error(
      `[scheduled] Completed with failed steps: ${result.failedSteps.join(', ')}`
    );
    process.exitCode = 1;
  }
}

if (
  process.argv[1]?.endsWith('index.ts') ||
  process.argv[1]?.endsWith('index.js')
) {
  main().catch((err) => {
    console.error(
      '[scheduled] Fatal error:',
      err instanceof Error ? err.message : err
    );
    process.exit(1);
  });
}
