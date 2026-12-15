import { z } from 'zod';
import {
  type GeminiCallOptions,
  type GeminiRawCaller,
  generateJsonWithRetry,
} from './gemini.js';
import { TAILORING_SYSTEM_PROMPT } from './prompts.js';

export interface ProfileBullet {
  id: string;
  text: string;
  tags: string[];
}

export interface ProfileExperience {
  company: string;
  role: string;
  dates: string;
  bullets: ProfileBullet[];
}

export interface ProfileProject {
  id: string;
  name: string;
  stack?: string;
  bullets: ProfileBullet[];
}

export interface ProfileEducation {
  degree: string;
  institution: string;
  dates: string;
  score: string;
}

export interface LearningSkill {
  name: string;
  label: string;
}

export interface MasterProfile {
  name: string;
  headline?: string;
  contact: {
    email: string;
    phone: string;
    location: string;
    links: string[];
  };
  summaries: Array<{ id: string; text: string }>;
  skills: {
    core: string[];
    learning: LearningSkill[];
  };
  experience: ProfileExperience[];
  projects: ProfileProject[];
  education: ProfileEducation[];
}

export const TailorBulletSchema = z.object({
  id: z.string().min(1),
  text: z.string().min(1).optional(),
});

export const TailorPlanSchema = z.object({
  summaryId: z.string().min(1),
  coreSkillsOrder: z.array(z.string().min(1)).min(1),
  learningSkills: z.array(z.string().min(1)).default([]),
  bullets: z.array(TailorBulletSchema).min(1),
  projectIds: z.array(z.string().min(1)).default([]),
  keywordsMatched: z.array(z.string()).default([]),
});

export type TailorPlan = z.infer<typeof TailorPlanSchema>;
export type TailorMode = 'tailor' | 'no_learning';

/**
 * Builds a safe fallback plan directly from the master profile with zero learning skills.
 */
export function buildMasterFallbackPlan(profile: MasterProfile): TailorPlan {
  return {
    summaryId: profile.summaries[0]?.id ?? '',
    coreSkillsOrder: [...profile.skills.core],
    learningSkills: [],
    bullets: profile.experience.flatMap((exp) =>
      exp.bullets.map((b) => ({ id: b.id }))
    ),
    projectIds: profile.projects.map((p) => p.id),
    keywordsMatched: [],
  };
}

/**
 * Calls Gemini to select and reorder profile content for a job description.
 */
export async function generateTailorPlan(
  caller: GeminiRawCaller,
  profile: MasterProfile,
  jobDescription: string,
  maxLearningSkills: number,
  mode: TailorMode = 'tailor',
  geminiOptions?: GeminiCallOptions
): Promise<TailorPlan> {
  const effectiveMaxLearning = mode === 'no_learning' ? 0 : maxLearningSkills;

  const prompt = [
    TAILORING_SYSTEM_PROMPT.replace('N', String(effectiveMaxLearning)),
    '',
    `Mode: ${mode}. Max learning skills allowed: ${effectiveMaxLearning}.`,
    'If mode is no_learning, learningSkills MUST be [].',
    '',
    'Master Profile:',
    JSON.stringify(profile),
    '',
    'Job Description:',
    jobDescription.slice(0, 6000),
    '',
    'Return strict JSON:',
    '{"summaryId":"...","coreSkillsOrder":["..."],"learningSkills":["..."],"bullets":[{"id":"...","text":"optional reworded text"}],"projectIds":["..."],"keywordsMatched":["..."]}',
  ].join('\n');

  const plan = await generateJsonWithRetry(
    caller,
    prompt,
    TailorPlanSchema,
    geminiOptions
  );
  if (mode === 'no_learning') {
    return { ...plan, learningSkills: [] };
  }
  return plan;
}
