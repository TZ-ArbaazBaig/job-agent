import type { Client } from '@notionhq/client';
import { generateEmailDraft } from '../ai/emailDraft.js';
import type { GeminiCallOptions, GeminiRawCaller } from '../ai/gemini.js';
import type { MasterProfile } from '../ai/tailor.js';
import { listRecentJobKeys, updateJob } from '../notion/jobsRepo.js';
import {
  buildAndSendTailoredResume,
  type TailorRunDeps,
} from '../tailorRun.js';
import { sendMessage } from '../telegram/bot.js';
import { buildJobCardButtons, formatJobCardText } from '../telegram/cards.js';
import type { Job } from '../types.js';

export interface NamedJobSource {
  name: string;
  fetch: () => Promise<Job[]>;
}

export interface FetchAndDedupeResult {
  jobs: Job[];
  sourceErrors: Array<{ source: string; error: string }>;
  duplicatesDropped: number;
}

/**
 * Round-robin interleaves jobs across sources while preserving within-source order.
 */
export function interleaveBySource(sourceBuckets: Job[][]): Job[] {
  const result: Job[] = [];
  const maxLen = sourceBuckets.reduce(
    (max, bucket) => Math.max(max, bucket.length),
    0
  );

  for (let i = 0; i < maxLen; i++) {
    for (const bucket of sourceBuckets) {
      if (i < bucket.length) {
        result.push(bucket[i]);
      }
    }
  }

  return result;
}

/**
 * Runs all job sources with per-source error isolation, interleaves across sources,
 * deduplicates within the batch, and drops jobs already present in Notion within `dedupeWindowDays`.
 */
export async function fetchAndDedupeJobs(
  sources: NamedJobSource[],
  notion: Client,
  jobsDbId: string,
  dedupeWindowDays = 90
): Promise<FetchAndDedupeResult> {
  const settled = await Promise.allSettled(
    sources.map(async (src) => ({
      name: src.name,
      jobs: await src.fetch(),
    }))
  );

  const sourceBuckets: Job[][] = [];
  const sourceErrors: Array<{ source: string; error: string }> = [];

  settled.forEach((result, idx) => {
    const sourceName = sources[idx]?.name ?? `source-${idx}`;
    if (result.status === 'fulfilled') {
      if (result.value.jobs.length > 0) {
        sourceBuckets.push(result.value.jobs);
      }
    } else {
      const message =
        result.reason instanceof Error
          ? result.reason.message
          : String(result.reason);
      console.error(`[pipeline] Source "${sourceName}" failed: ${message}`);
      sourceErrors.push({ source: sourceName, error: message });
    }
  });

  const rawJobs = interleaveBySource(sourceBuckets);

  // Step 1: In-batch deduplication (by normalized job ID and canonicalUrl)
  const seenIds = new Set<string>();
  const seenUrls = new Set<string>();
  const uniqueInBatch: Job[] = [];
  let duplicatesDropped = 0;

  for (const job of rawJobs) {
    if (seenIds.has(job.id) || (job.canonicalUrl && seenUrls.has(job.canonicalUrl))) {
      duplicatesDropped += 1;
      continue;
    }
    seenIds.add(job.id);
    if (job.canonicalUrl) seenUrls.add(job.canonicalUrl);
    uniqueInBatch.push(job);
  }

  // Step 2: Cross-source rolling-window deduplication against Notion (bulk paginated fetch)
  if (uniqueInBatch.length === 0) {
    return {
      jobs: [],
      sourceErrors,
      duplicatesDropped,
    };
  }

  const recent = await listRecentJobKeys(notion, jobsDbId, dedupeWindowDays);
  const freshJobs: Job[] = [];

  for (const job of uniqueInBatch) {
    const matchesId = Boolean(job.id && recent.ids.has(job.id));
    const matchesUrl = Boolean(job.canonicalUrl && recent.urls.has(job.canonicalUrl));
    if (matchesId || matchesUrl) {
      duplicatesDropped += 1;
      continue;
    }
    freshJobs.push(job);
  }

  return {
    jobs: freshJobs,
    sourceErrors,
    duplicatesDropped,
  };
}

export interface NotifyPipelineDeps {
  notion: Client;
  jobsDbId: string;
  telegramToken: string;
  telegramChatId: string;
  geminiCaller: GeminiRawCaller;
  profile: MasterProfile;
  template: string;
  maxLearningSkills: number;
  maxTailorPerRun: number;
  minScore: number;
  compiler?: TailorRunDeps['compiler'];
  geminiOptions?: GeminiCallOptions;
}

export interface NotifyPipelineResult {
  notified: number;
  tailored: number;
  tailorOnly: number;
  failed?: number;
}

/**
 * Notifies Telegram for every job scoring >= minScore:
 * - Skips jobs already marked Notified to prevent duplicate notifications.
 * - Isolates failures per job so one error does not abort remaining jobs.
 * - Jobs with a JD (up to maxTailorPerRun) get a tailored PDF + email draft + card.
 * - Jobs without a JD (or beyond maxTailorPerRun) get a Tailor-only card.
 */
export async function notifyScoredJobs(
  jobs: Job[],
  deps: NotifyPipelineDeps
): Promise<NotifyPipelineResult> {
  let notified = 0;
  let tailored = 0;
  let tailorOnly = 0;
  let failed = 0;

  for (const job of jobs) {
    if ((job.score ?? 0) < deps.minScore) continue;
    if (job.status === 'Notified') continue;

    try {
      if (job.description && tailored < deps.maxTailorPerRun) {
        await buildAndSendTailoredResume(job, job.description, 'tailor', {
          notion: deps.notion,
          jobsDbId: deps.jobsDbId,
          telegramToken: deps.telegramToken,
          telegramChatId: deps.telegramChatId,
          geminiCaller: deps.geminiCaller,
          profile: deps.profile,
          template: deps.template,
          maxLearningSkills: deps.maxLearningSkills,
          compiler: deps.compiler,
          geminiOptions: deps.geminiOptions,
          draftEmail: (j, p) =>
            generateEmailDraft(deps.geminiCaller, j, p, deps.geminiOptions),
        });
        tailored += 1;
        notified += 1;
        continue;
      }

      const updated: Job = {
        ...job,
        status: 'Notified',
      };

      await sendMessage(
        deps.telegramToken,
        deps.telegramChatId,
        formatJobCardText(updated),
        { replyMarkup: buildJobCardButtons(updated) }
      );

      if (job.notionPageId) {
        await updateJob(deps.notion, job.notionPageId, { status: 'Notified' });
      }

      tailorOnly += 1;
      notified += 1;
    } catch (err) {
      failed += 1;
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[notify] Failed for job ${job.shortId} (${job.company}): ${msg}`);
    }
  }

  return { notified, tailored, tailorOnly, failed };
}
