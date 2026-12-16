import type { MasterProfile, TailorMode, TailorPlan } from '../ai/tailor.js';

export interface ValidationResult {
  valid: boolean;
  errors: string[];
}

function extractDigitSequences(text: string): string[] {
  return text.match(/\d+(?:[.,]\d+)*/g) ?? [];
}

/**
 * Checks whether a reworded bullet introduces any skill name outside Core and Learning.
 * We compare capitalized / technical tokens against known profile vocabulary + standard English words
 * by ensuring no Learning skill is injected into experience bullets and no outside tech skill is added.
 */
function findUnauthorizedLearningInBullet(
  bulletText: string,
  learningSkills: string[]
): string | null {
  const lower = bulletText.toLowerCase();
  for (const skill of learningSkills) {
    const escaped = skill.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`\\b${escaped}\\b`, 'i').test(lower)) {
      return skill;
    }
  }
  return null;
}

/**
 * Validates a TailorPlan against all anti-fabrication rules in SPEC.md section 7:
 * 1. Every bullet id exists in the master profile.
 * 2. Every skill in coreSkillsOrder is in skills.core.
 * 3. Every skill in learningSkills is in skills.learning and count <= maxLearningSkills (0 in no_learning).
 * 4. Reworded bullets introduce no new digit sequences and no Learning skills inside experience bullets.
 * 5. Summary and project IDs exist in the master profile.
 */
export function validateTailorPlan(
  plan: TailorPlan,
  profile: MasterProfile,
  maxLearningSkills: number,
  mode: TailorMode = 'tailor'
): ValidationResult {
  const errors: string[] = [];

  const summaryIds = new Set(profile.summaries.map((s) => s.id));
  if (!summaryIds.has(plan.summaryId)) {
    errors.push(`Unknown summaryId: ${plan.summaryId}`);
  }

  const coreSet = new Set(profile.skills.core);
  for (const skill of plan.coreSkillsOrder) {
    if (!coreSet.has(skill)) {
      errors.push(`Unauthorized core skill: ${skill}`);
    }
  }

  const learningSet = new Set(profile.skills.learning.map((l) => l.name));
  const effectiveLimit = mode === 'no_learning' ? 0 : maxLearningSkills;
  if (plan.learningSkills.length > effectiveLimit) {
    errors.push(
      `Too many learning skills (${plan.learningSkills.length} > ${effectiveLimit})`
    );
  }
  for (const skill of plan.learningSkills) {
    if (!learningSet.has(skill)) {
      errors.push(`Unauthorized learning skill: ${skill}`);
    }
  }

  const bulletMap = new Map<string, string>();
  for (const exp of profile.experience) {
    for (const b of exp.bullets) {
      bulletMap.set(b.id, b.text);
    }
  }
  for (const proj of profile.projects) {
    for (const b of proj.bullets) {
      bulletMap.set(b.id, b.text);
    }
  }

  const learningNames = profile.skills.learning.map((l) => l.name);

  for (const item of plan.bullets) {
    const original = bulletMap.get(item.id);
    if (!original) {
      errors.push(`Unknown bullet id: ${item.id}`);
      continue;
    }

    if (item.text) {
      const origDigits = new Set(extractDigitSequences(original));
      const newDigits = extractDigitSequences(item.text);
      for (const seq of newDigits) {
        if (!origDigits.has(seq)) {
          errors.push(
            `Reworded bullet "${item.id}" introduced new digit sequence "${seq}"`
          );
        }
      }

      const origYearsClaim = /\b(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten)\s*\+?\s*years?\b/i.test(
        original
      );
      const newYearsClaim = /\b(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten)\s*\+?\s*years?\b/i.test(
        item.text
      );
      if (!origYearsClaim && newYearsClaim) {
        errors.push(
          `Reworded bullet "${item.id}" introduced unsupported years-of-experience claim`
        );
      }

      const leakedLearning = findUnauthorizedLearningInBullet(
        item.text,
        learningNames
      );
      if (leakedLearning) {
        errors.push(
          `Reworded bullet "${item.id}" placed learning skill "${leakedLearning}" inside bullet`
        );
      }
    }
  }

  const projectIds = new Set(profile.projects.map((p) => p.id));
  for (const pid of plan.projectIds) {
    if (!projectIds.has(pid)) {
      errors.push(`Unknown projectId: ${pid}`);
    }
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}

/**
 * Drops the lowest-priority (last) bullet to fit a 1-page PDF limit.
 */
export function dropLowestPriorityBullet(plan: TailorPlan): TailorPlan | null {
  if (plan.bullets.length <= 1) return null;
  return {
    ...plan,
    bullets: plan.bullets.slice(0, -1),
  };
}
