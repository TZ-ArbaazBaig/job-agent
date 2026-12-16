import { z } from 'zod';
import type { Job } from '../types.js';
import {
  type GeminiCallOptions,
  type GeminiRawCaller,
  generateJsonWithRetry,
} from './gemini.js';
import { EMAIL_DRAFT_SYSTEM_PROMPT } from './prompts.js';
import type { MasterProfile } from './tailor.js';

const EmailDraftSchema = z.object({
  subject: z.string().trim().min(1).max(200),
  body: z.string().trim().min(1).max(1900),
});

export interface EmailDraft {
  subject: string;
  body: string;
}

const WORD_NUMBERS: Record<string, number> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
};

const MONTH_INDEX: Record<string, number> = {
  jan: 0,
  feb: 1,
  mar: 2,
  apr: 3,
  may: 4,
  jun: 5,
  jul: 6,
  aug: 7,
  sep: 8,
  oct: 9,
  nov: 10,
  dec: 11,
};

function parseMonthYear(token: string, now: Date): number | null {
  const clean = token.trim().toLowerCase();
  if (!clean) return null;
  if (clean === 'present' || clean === 'current') {
    return now.getUTCFullYear() * 12 + now.getUTCMonth();
  }
  const match = clean.match(/^([a-z]{3,9})\s+(\d{4})$/i);
  if (!match) return null;
  const month = MONTH_INDEX[match[1].slice(0, 3).toLowerCase()];
  const year = Number(match[2]);
  if (month === undefined || !Number.isFinite(year)) return null;
  return year * 12 + month;
}

/**
 * Computes verified professional experience in years from profile.experience[].dates.
 * Falls back to 1.5 if dates cannot be parsed.
 */
export function computeVerifiedExperienceYears(
  profile: MasterProfile,
  now = new Date()
): number {
  let totalMonths = 0;
  for (const exp of profile.experience) {
    const parts = exp.dates.split(/[-–—]/);
    if (parts.length !== 2) continue;
    const start = parseMonthYear(parts[0], now);
    const end = parseMonthYear(parts[1], now);
    if (start !== null && end !== null && end >= start) {
      totalMonths += end - start + 1;
    }
  }
  if (totalMonths <= 0) return 1.5;
  return Math.round((totalMonths / 12) * 2) / 2;
}

/**
 * Checks an email draft for fabricated years of experience or learning skills
 * misrepresented as professional/production experience.
 */
export function findUnsupportedEmailClaims(
  text: string,
  profile: MasterProfile,
  now = new Date()
): string[] {
  const issues: string[] = [];
  const verifiedYears = computeVerifiedExperienceYears(profile, now);
  const maxAllowedYears = Math.max(2, Math.ceil(verifiedYears));

  const yearPattern =
    /\b(?:over\s+)?(\d+(?:\.\d+)?|one|two|three|four|five|six|seven|eight|nine|ten)\s*\+?\s*years?(?:\s+of)?(?:\s+professional|\s+production|\s+industry)?\s*(?:experience|exp)?\b/gi;
  for (const match of text.matchAll(yearPattern)) {
    const rawVal = match[1].toLowerCase();
    const numeric = WORD_NUMBERS[rawVal] ?? Number(rawVal);
    if (Number.isFinite(numeric) && numeric > maxAllowedYears) {
      issues.push(
        `Claimed "${match[0]}" exceeds verified experience (~${verifiedYears} years)`
      );
    }
  }

  const lower = text.toLowerCase();
  for (const learning of profile.skills.learning) {
    const escaped = learning.name
      .toLowerCase()
      .replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const prodPattern = new RegExp(
      `(?:production|professional|extensive|strong|solid|hands-on|years\\s+of)[^.!?\\n]{0,40}\\b${escaped}\\b|\\b${escaped}\\b[^.!?\\n]{0,30}(?:production|professional|extensive)\\s+experience`,
      'i'
    );
    if (prodPattern.test(lower)) {
      issues.push(
        `Learning skill "${learning.name}" presented as professional/production experience`
      );
    }
  }

  return issues;
}

/**
 * Counts whitespace-separated words in a string.
 */
export function countWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}

/**
 * Detects common leftover template placeholders such as [Company], {{role}}, or <name>.
 */
export function hasLeftoverPlaceholders(text: string): boolean {
  return /\{\{[^}]+\}\}|\[(?:company|role|name|title|date|skill)[^\]]*\]|<(?:company|role|name|title)>/i.test(
    text
  );
}

/**
 * Deterministic fallback email draft if Gemini fails or violates constraints.
 */
export function buildFallbackEmailDraft(
  job: Job,
  profile: MasterProfile
): EmailDraft {
  const topSkills = profile.skills.core.slice(0, 3).join(', ');
  return {
    subject: `Application for ${job.title} - ${profile.name}`,
    body: [
      'Hi Hiring Team,',
      '',
      `I am writing to apply for the ${job.title} position at ${job.company}. I have hands-on experience building production applications with ${topSkills}, and I would welcome the chance to contribute to your team.`,
      '',
      'I have attached my tailored resume for your review. Thank you for your time and consideration.',
      '',
      `Best regards,`,
      profile.name,
    ].join('\n'),
  };
}

/**
 * Generates a concise (<150 words), factually grounded application email with no placeholders.
 * Uses a conservative generic fallback when JD is missing/incomplete or if AI output contains unsupported claims.
 */
export async function generateEmailDraft(
  caller: GeminiRawCaller,
  job: Job,
  profile: MasterProfile,
  geminiOptions?: GeminiCallOptions
): Promise<EmailDraft> {
  if (!job.description || job.description.trim().length < 40) {
    return buildFallbackEmailDraft(job, profile);
  }

  const verifiedYears = computeVerifiedExperienceYears(profile);
  const experienceSummary = profile.experience
    .map((exp) => `${exp.role} at ${exp.company} (${exp.dates})`)
    .join('; ');
  const learningList = profile.skills.learning
    .map((l) => `${l.name} (${l.label})`)
    .join(', ');

  const prompt = [
    EMAIL_DRAFT_SYSTEM_PROMPT,
    '',
    `Candidate: ${profile.name}`,
    `Verified Professional Experience (~${verifiedYears} years total): ${experienceSummary}`,
    `Verified Core Skills: ${profile.skills.core.slice(0, 10).join(', ')}`,
    learningList
      ? `Currently Learning (DO NOT describe as production/professional experience): ${learningList}`
      : '',
    `Personal Projects: ${profile.projects.map((p) => p.name).join(', ')}`,
    `Summaries: ${profile.summaries.map((s) => s.text).join(' | ')}`,
    '',
    `Target Role: ${job.title} at ${job.company} (${job.location})`,
    `JD excerpt: ${job.description.slice(0, 1200)}`,
    '',
    'Return strict JSON: {"subject":"...","body":"..."}',
  ]
    .filter(Boolean)
    .join('\n');

  try {
    const draft = await generateJsonWithRetry(
      caller,
      prompt,
      EmailDraftSchema,
      geminiOptions
    );

    const claimIssues = findUnsupportedEmailClaims(
      `${draft.subject}\n${draft.body}`,
      profile
    );
    if (
      countWords(draft.body) > 150 ||
      hasLeftoverPlaceholders(draft.subject) ||
      hasLeftoverPlaceholders(draft.body) ||
      claimIssues.length > 0
    ) {
      console.warn(
        `[emailDraft] Draft violated word/placeholder/accuracy check for ${job.shortId}; using fallback${
          claimIssues.length > 0 ? `: ${claimIssues.join('; ')}` : ''
        }`
      );
      return buildFallbackEmailDraft(job, profile);
    }

    return draft;
  } catch (err) {
    console.warn(
      `[emailDraft] Gemini failed for ${job.shortId}; using fallback:`,
      err instanceof Error ? err.message : err
    );
    return buildFallbackEmailDraft(job, profile);
  }
}
