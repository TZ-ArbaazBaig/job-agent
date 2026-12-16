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
  experienceYears?: number;
  coreSkills: string[];
  learningSkills: string[];
  summary: string;
}

export interface ExperienceRequirement {
  minYears: number | null;
  maxYears: number | null;
  isMandatory: boolean;
}

export interface ExperienceCalibration {
  adjustedScore: number;
  penalty: number;
  eligibilityMismatch: boolean;
  requirement: ExperienceRequirement;
  mismatchNote: string | null;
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
  positiveMatches: z.array(z.string()).optional(),
  roleAlignment: z.string().optional(),
  experienceMismatch: z.string().optional(),
});

const ScoreBatchSchema = z.array(ScoreItemSchema);

/**
 * Returns true when a non-null job description looks like a truncated snippet
 * (e.g., < 350 chars or starting/ending with an ellipsis) rather than a full JD.
 */
export function isIncompleteDescription(
  description: string | null | undefined
): boolean {
  if (!description) return false;
  const trimmed = description.trim();
  if (!trimmed) return false;
  if (trimmed.length < 350) return true;
  return /^(?:\.\.\.|…)|(?:\.\.\.|…)$/.test(trimmed);
}

/**
 * Extracts minimum and maximum years-of-experience requirements from job text
 * and distinguishes mandatory requirements from preferred/nice-to-have mentions.
 */
export function extractExperienceRequirement(
  text: string | null | undefined
): ExperienceRequirement {
  if (!text || !text.trim()) {
    return { minYears: null, maxYears: null, isMandatory: false };
  }

  const normalized = text.replace(/\s+/g, ' ');
  const rangeOrMinRegex =
    /(?:minimum|min\.?|at\s+least|requires?|required)?\s*(\d{1,2})\s*(?:[-–—to]{1,3}\s*(\d{1,2}))?\s*\+?\s*(?:years?|yrs?)(?:\s+of)?\s*(?:relevant|professional|industry|software|frontend|backend|full[\s-]*stack|development|engineering)?\s*(?:experience|exp)?/gi;

  let bestMin: number | null = null;
  let bestMax: number | null = null;
  let bestMandatory = false;

  for (const match of normalized.matchAll(rangeOrMinRegex)) {
    const startIdx = match.index ?? 0;
    const minVal = Number(match[1]);
    const maxVal = match[2] ? Number(match[2]) : null;
    if (!Number.isFinite(minVal) || minVal <= 0 || minVal > 20) continue;

    // Inspect surrounding clause (~50 chars before, ~40 chars after) for preferred vs mandatory cues.
    const windowStart = Math.max(0, startIdx - 50);
    const windowEnd = Math.min(normalized.length, startIdx + match[0].length + 40);
    const context = normalized.slice(windowStart, windowEnd).toLowerCase();

    const hasPreferredCue =
      /\b(?:preferred|nice\s+to\s+have|good\s+to\s+have|bonus|plus|ideally|desirable)\b/i.test(
        context
      );
    const hasMandatoryCue =
      /\b(?:required|must\s+have|mandatory|minimum|at\s+least|min\.?)\b/i.test(
        context
      );
    const isMandatory = hasMandatoryCue || !hasPreferredCue;

    if (
      bestMin === null ||
      (isMandatory && !bestMandatory) ||
      (isMandatory === bestMandatory && minVal > bestMin)
    ) {
      bestMin = minVal;
      bestMax = maxVal && Number.isFinite(maxVal) && maxVal >= minVal ? maxVal : null;
      bestMandatory = isMandatory;
    }
  }

  return { minYears: bestMin, maxYears: bestMax, isMandatory: bestMandatory };
}

/**
 * Applies a deterministic score calibration when a job's mandatory experience
 * exceeds the candidate's verified professional experience (~1.5 years).
 */
export function applyExperienceCalibration(
  rawScore: number,
  jobText: string | null | undefined,
  candidateYears = 1.5
): ExperienceCalibration {
  const requirement = extractExperienceRequirement(jobText);
  const clampedRaw = Math.max(0, Math.min(100, Math.round(rawScore)));

  if (requirement.minYears === null || requirement.minYears <= candidateYears) {
    return {
      adjustedScore: clampedRaw,
      penalty: 0,
      eligibilityMismatch: false,
      requirement,
      mismatchNote: null,
    };
  }

  const gap = requirement.minYears - candidateYears;
  if (!requirement.isMandatory) {
    const minorPenalty = gap >= 3 ? 3 : 0;
    return {
      adjustedScore: Math.max(0, clampedRaw - minorPenalty),
      penalty: minorPenalty,
      eligibilityMismatch: false,
      requirement,
      mismatchNote: `Preferred ${requirement.minYears}+ yrs vs ~${candidateYears} yrs`,
    };
  }

  let penalty = 0;
  let maxCap = 100;
  let eligibilityMismatch = false;

  if (gap >= 3) {
    penalty = 30;
    maxCap = 55;
    eligibilityMismatch = true;
  } else if (gap >= 1.5) {
    penalty = 15;
    maxCap = gap >= 2 ? 69 : 74;
    eligibilityMismatch = true;
  } else {
    penalty = 5;
  }

  const adjustedScore = Math.max(0, Math.min(maxCap, clampedRaw - penalty));
  return {
    adjustedScore,
    penalty,
    eligibilityMismatch,
    requirement,
    mismatchNote: `Mandatory ${requirement.minYears}+ yrs vs ~${candidateYears} yrs`,
  };
}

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

export function buildBatchPrompt(
  batch: Job[],
  profile: CompactProfile
): string {
  const compactJobs = batch.map((job) => ({
    id: job.id,
    title: job.title,
    company: job.company,
    location: job.location,
    descriptionComplete:
      job.description !== null && !isIncompleteDescription(job.description),
    description: job.description
      ? job.description.slice(0, 1500)
      : null,
  }));

  return [
    SCORING_SYSTEM_PROMPT,
    '',
    'Scoring rubric:',
    '- Technical skill match (Core skills count as verified; Learning skills do NOT count as production experience).',
    '- Alternative (OR) vs mandatory (AND) stacks: when a JD lists alternatives (e.g., "Node.js or Python or Go", "React/Angular/Vue"), do NOT penalize or list unchosen alternatives in missingSkills if the candidate already matches at least one listed option in Core skills. Continue penalizing genuinely mandatory (AND) technologies that are missing.',
    '- Relevant professional experience & role alignment (frontend / backend / full stack).',
    '- Experience requirement compatibility (mandatory vs preferred) & seniority mismatch.',
    '- Location compatibility & JD completeness (do not score high solely on title match).',
    '',
    'Candidate Profile:',
    JSON.stringify({
      ...profile,
      experienceYears: profile.experienceYears ?? 1.5,
    }),
    '',
    'Return a JSON array with one object per job:',
    '[{"id":"...","score":0-100,"reason":"max 2 sentences","missingSkills":[],"positiveMatches":[],"roleAlignment":"...","experienceMismatch":"..."}]',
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
  const passed: Job[] = [];
  const skipped: Job[] = [];
  const eligible: Job[] = [];

  for (const job of jobs) {
    const filter = preFilterJob(job, searchConfig);
    if (!filter.pass) {
      skipped.push({
        ...job,
        score: 0,
        scoreReason: filter.reason ?? 'Pre-filtered',
        status: 'Skipped',
      });
    } else {
      eligible.push(job);
    }
  }

  const toScore = eligible.slice(0, cap);
  const cappedDropped = Math.max(0, eligible.length - toScore.length);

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

      const candidateYears = profile.experienceYears ?? 1.5;
      const calibration = applyExperienceCalibration(
        scored.score,
        job.description ?? job.title,
        candidateYears
      );
      const incompleteJd =
        job.description !== null && isIncompleteDescription(job.description);
      const score = calibration.adjustedScore;
      const reasonParts = [scored.reason];
      if (calibration.mismatchNote && calibration.eligibilityMismatch) {
        reasonParts.push(`[${calibration.mismatchNote}]`);
      }
      if (job.description === null) {
        reasonParts.push('(title-only score)');
      } else if (incompleteJd) {
        reasonParts.push('(incomplete JD — verify full JD)');
      }
      const reason = reasonParts.join(' ');
      const status = score < options.minScore ? 'Skipped' : 'New';

      console.log(
        `[score] ${job.shortId} raw=${Math.round(scored.score)} final=${score} status=${status}` +
          (incompleteJd ? ' incompleteJD=true' : '') +
          (calibration.mismatchNote ? ` exp="${calibration.mismatchNote}"` : '') +
          (scored.missingSkills.length > 0
            ? ` missing=${scored.missingSkills.slice(0, 5).join(',')}`
            : '')
      );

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
