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
 * Generates a concise (<150 words), human application email with no placeholders.
 */
export async function generateEmailDraft(
  caller: GeminiRawCaller,
  job: Job,
  profile: MasterProfile,
  geminiOptions?: GeminiCallOptions
): Promise<EmailDraft> {
  const prompt = [
    EMAIL_DRAFT_SYSTEM_PROMPT,
    '',
    `Candidate: ${profile.name}`,
    `Core Skills: ${profile.skills.core.slice(0, 8).join(', ')}`,
    `Summaries: ${profile.summaries.map((s) => s.text).join(' | ')}`,
    '',
    `Target Role: ${job.title} at ${job.company} (${job.location})`,
    job.description ? `JD excerpt: ${job.description.slice(0, 1200)}` : '',
    '',
    'Return strict JSON: {"subject":"...","body":"..."}',
  ].join('\n');

  try {
    const draft = await generateJsonWithRetry(
      caller,
      prompt,
      EmailDraftSchema,
      geminiOptions
    );

    if (
      countWords(draft.body) > 150 ||
      hasLeftoverPlaceholders(draft.subject) ||
      hasLeftoverPlaceholders(draft.body)
    ) {
      console.warn(
        `[emailDraft] Draft violated word/placeholder check for ${job.shortId}; using fallback`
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
