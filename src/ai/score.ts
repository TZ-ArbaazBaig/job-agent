import type { Client } from '@notionhq/client';
import { z } from 'zod';
import { createJob } from '../notion/jobsRepo.js';
import type { SearchConfig } from '../sources/adzuna.js';
import type { Job } from '../types.js';
import {
  type GeminiCallOptions,
  type GeminiRawCaller,
  generateJsonWithRetry,
} from './gemini.js';
import { SCORING_SYSTEM_PROMPT } from './prompts.js';

export interface CompactProfile {
  name: string;
  location: string;
  coreSkills: string[];
  learningSkills: string[];
  summary: string;
}

export interface PreFilterResult {
  pass: boolean;
  reason?: string;
}

export interface ScoreRunOptions {
  minScore: number;
  batchSize?: number;
  geminiOptions?: GeminiCallOptions;
}

export interface ScoreRunSummary {
  passed: Job[];
  skipped: Job[];
  failedBatches: number;
  cappedDropped: number;
}

const ScoreItemSchema = z.object({
  id: z.string().min(1),
  score: z.number().min(0).max(100),
  reason: z.string().min(1),
  missingSkills: z.array(z.string()).default([]),
});

const ScoreBatchSchema = z.array(ScoreItemSchema);

/**
 * Deterministic pre-filter before any Gemini call:
 * excludes unwanted titles, scam signals, free-mail company contacts, and mismatched locations.
 */
export function preFilterJob(
  job: Job,
  searchConfig: SearchConfig
): PreFilterResult {
  const lowerTitle = job.title.toLowerCase();
  for (const word of searchConfig.excludedTitleWords) {
    const cleanWord = word.trim().toLowerCase();
    if (!cleanWord) continue;
    const pattern = new RegExp(`\\b${cleanWord.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
    if (pattern.test(lowerTitle)) {
      return { pass: false, reason: `Pre-filter: excluded word "${word}"` };
    }
  }

  const combinedText = `${job.title}\n${job.description ?? ''}`.toLowerCase();
  for (const phrase of searchConfig.scamPhrases) {
    const cleanPhrase = phrase.trim().toLowerCase();
    if (cleanPhrase && combinedText.includes(cleanPhrase)) {
      return { pass: false, reason: `Pre-filter: scam flag "${phrase}"` };
    }
  }

  if (job.recruiterEmail) {
    const domain = job.recruiterEmail.split('@')[1]?.toLowerCase() ?? '';
    if (
      searchConfig.freeEmailDomains.some(
        (freeDomain) => freeDomain.toLowerCase() === domain
      )
    ) {
      return {
        pass: false,
        reason: `Pre-filter: free-mail recruiter address (${domain})`,
      };
    }
  }

  const lowerLoc = job.location.toLowerCase();
  const isNeutralLoc =
    !lowerLoc ||
    lowerLoc === 'not specified' ||
    lowerLoc.includes('remote') ||
    lowerLoc.includes('anywhere');

  if (!isNeutralLoc && searchConfig.locations.length > 0) {
    const matchesLocation = searchConfig.locations.some((loc) =>
      lowerLoc.includes(loc.trim().toLowerCase())
    );
    if (!matchesLocation) {
      return {
        pass: false,
        reason: `Pre-filter: location "${job.location}" outside target locations`,
      };
    }
  }

  return { pass: true };
}

function buildBatchPrompt(
  batch: Job[],
  profile: CompactProfile
): string {
  const compactJobs = batch.map((job) => ({
    id: job.id,
    title: job.title,
    company: job.company,
    location: job.location,
    description: job.description
      ? job.description.slice(0, 1500)
      : null,
  }));

  return [
    SCORING_SYSTEM_PROMPT,
    '',
    'Candidate Profile:',
    JSON.stringify(profile),
    '',
    'Return a JSON array with one object per job:',
    '[{"id":"...","score":0-100,"reason":"max 2 sentences","missingSkills":[]}]',
    '',
    'Jobs:',
    JSON.stringify(compactJobs),
  ].join('\n');
}

/**
 * Pre-filters, caps, batch-scores via Gemini, and saves all results to Notion.
 */
export async function scoreAndSaveJobs(
  jobs: Job[],
  profile: CompactProfile,
  searchConfig: SearchConfig,
  caller: GeminiRawCaller,
  notion: Client,
  jobsDbId: string,
  options: ScoreRunOptions
): Promise<ScoreRunSummary> {
  const cap = searchConfig.maxJobsPerRun || 40;
  const cappedJobs = jobs.slice(0, cap);
  const cappedDropped = Math.max(0, jobs.length - cappedJobs.length);

  const passed: Job[] = [];
  const skipped: Job[] = [];
  const toScore: Job[] = [];

  for (const job of cappedJobs) {
    const filter = preFilterJob(job, searchConfig);
    if (!filter.pass) {
      const saved = await createJob(notion, jobsDbId, {
        ...job,
        score: 0,
        scoreReason: filter.reason ?? 'Pre-filtered',
        status: 'Skipped',
      });
      skipped.push(saved);
    } else {
      toScore.push(job);
    }
  }

  const batchSize = options.batchSize ?? 5;
  let failedBatches = 0;

  for (let i = 0; i < toScore.length; i += batchSize) {
    const batch = toScore.slice(i, i + batchSize);
    const prompt = buildBatchPrompt(batch, profile);

    let results: z.infer<typeof ScoreBatchSchema>;
    try {
      results = await generateJsonWithRetry(
        caller,
        prompt,
        ScoreBatchSchema,
        options.geminiOptions
      );
    } catch (err) {
      failedBatches += 1;
      console.error(
        `[score] Batch ${Math.floor(i / batchSize) + 1} skipped after AI failure:`,
        err instanceof Error ? err.message : err
      );
      continue;
    }

    const byId = new Map(results.map((r) => [r.id, r]));

    for (const job of batch) {
      const scored = byId.get(job.id);
      if (!scored) {
        console.warn(`[score] Missing AI score for job ${job.shortId}; skipping`);
        continue;
      }

      const score = Math.round(scored.score);
      const reason =
        job.description === null
          ? `${scored.reason} (title-only score)`
          : scored.reason;
      const status = score < options.minScore ? 'Skipped' : 'New';

      const saved = await createJob(notion, jobsDbId, {
        ...job,
        score,
        scoreReason: reason,
        status,
      });

      if (status === 'Skipped') {
        skipped.push(saved);
      } else {
        passed.push(saved);
      }
    }
  }

  return {
    passed,
    skipped,
    failedBatches,
    cappedDropped,
  };
}
