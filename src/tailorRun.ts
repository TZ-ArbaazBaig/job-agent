import fs from 'node:fs/promises';
import path from 'node:path';
import type { Client } from '@notionhq/client';
import { generateEmailDraft } from './ai/emailDraft.js';
import { createGeminiCaller, type GeminiCallOptions, type GeminiRawCaller } from './ai/gemini.js';
import {
  buildMasterFallbackPlan,
  generateTailorPlan,
  type MasterProfile,
  type TailorMode,
  type TailorPlan,
} from './ai/tailor.js';
import { loadConfig } from './config.js';
import { createNotionClient } from './notion/client.js';
import {
  findByShortId,
  readJdFromPageBody,
  updateJob,
} from './notion/jobsRepo.js';
import {
  buildResumeFilename,
  compileOnePageResume,
  type PdfCompiler,
} from './resume/compile.js';
import { validateTailorPlan } from './resume/validate.js';
import { sendDocument, sendMessage } from './telegram/bot.js';
import { buildJobCardButtons, formatJobCardText } from './telegram/cards.js';
import type { Job } from './types.js';

export interface TailorRunDeps {
  notion: Client;
  jobsDbId: string;
  telegramToken: string;
  telegramChatId: string;
  geminiCaller: GeminiRawCaller;
  profile: MasterProfile;
  template: string;
  maxLearningSkills: number;
  outDir?: string;
  compiler?: PdfCompiler;
  geminiOptions?: GeminiCallOptions;
  draftEmail?: (job: Job, profile: MasterProfile) => Promise<{ subject: string; body: string }>;
}

async function runWithOperationContext<T>(
  operation: string,
  shortId: string,
  fn: () => Promise<T>
): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`[tailorRun] ${operation} failed for ${shortId}: ${msg}`, {
      cause: err,
    });
  }
}

/**
 * Generates, validates (with 1 retry + master fallback), compiles, and delivers
 * a tailored 1-page resume PDF for a job.
 */
export async function buildAndSendTailoredResume(
  job: Job,
  jdText: string,
  mode: TailorMode,
  deps: TailorRunDeps
): Promise<Job> {
  const canReuseExistingPdf = mode === 'tailor' && Boolean(job.resumeFileId);

  let fileId = job.resumeFileId ?? '';
  let fileName = job.resumeFileName || buildResumeFilename(job.company);
  let learningUsed = job.learningUsed;

  if (!canReuseExistingPdf) {
    let chosenPlan: TailorPlan | null = null;

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const candidate = await runWithOperationContext(
          'generateTailorPlan',
          job.shortId,
          () =>
            generateTailorPlan(
              deps.geminiCaller,
              deps.profile,
              jdText,
              deps.maxLearningSkills,
              mode,
              deps.geminiOptions
            )
        );
        const check = validateTailorPlan(
          candidate,
          deps.profile,
          deps.maxLearningSkills,
          mode
        );
        if (check.valid) {
          chosenPlan = candidate;
          break;
        }
        console.warn(
          `[tailor] Validation failed (attempt ${attempt + 1}): ${check.errors.join('; ')}`
        );
      } catch (err) {
        console.warn(
          `[tailor] Tailor attempt ${attempt + 1} failed:`,
          err instanceof Error ? err.message : err
        );
      }
    }

    if (!chosenPlan) {
      console.warn('[tailor] Falling back to master resume without learning skills');
      chosenPlan = buildMasterFallbackPlan(deps.profile);
    }

    fileName = buildResumeFilename(job.company);
    const outDir = deps.outDir ?? path.resolve(process.cwd(), 'out');

    const { pdfBuffer, finalPlan } = await runWithOperationContext(
      'compileOnePageResume',
      job.shortId,
      () =>
        compileOnePageResume(
          deps.template,
          deps.profile,
          chosenPlan!,
          outDir,
          fileName,
          deps.compiler
        )
    );

    const doc = await runWithOperationContext('sendDocument', job.shortId, () =>
      sendDocument(
        deps.telegramToken,
        deps.telegramChatId,
        pdfBuffer,
        fileName,
        `Tailored resume for ${job.title} @ ${job.company}`
      )
    );

    fileId = doc.fileId;
    learningUsed = mode === 'no_learning' ? [] : finalPlan.learningSkills;
  }

  let emailSubject = job.emailSubject;
  let emailBody = job.emailBody;
  if (deps.draftEmail && (!emailSubject || !emailBody)) {
    const draft = await runWithOperationContext(
      'generateEmailDraft',
      job.shortId,
      () => deps.draftEmail!(job, deps.profile)
    );
    emailSubject = draft.subject;
    emailBody = draft.body;
  }

  const updatedJob: Job = {
    ...job,
    description: jdText,
    status: 'Notified',
    resumeFileId: fileId,
    resumeFileName: fileName,
    learningUsed,
    emailSubject,
    emailBody,
  };

  try {
    await runWithOperationContext('sendMessage', job.shortId, () =>
      sendMessage(
        deps.telegramToken,
        deps.telegramChatId,
        formatJobCardText(updatedJob),
        { replyMarkup: buildJobCardButtons(updatedJob) }
      )
    );
  } catch (err) {
    // Persist the uploaded resumeFileId and email draft without setting Notified
    // so recovery can send only the card without duplicating PDF generation/upload.
    if (job.notionPageId) {
      try {
        await updateJob(deps.notion, job.notionPageId, {
          resumeFileId: fileId,
          resumeFileName: fileName,
          learningUsed,
          emailSubject,
          emailBody,
        });
      } catch {
        // Best-effort partial-state save; keep original sendMessage error.
      }
    }
    throw err;
  }

  if (job.notionPageId) {
    await runWithOperationContext('updateJob', job.shortId, () =>
      updateJob(deps.notion, job.notionPageId!, {
        status: updatedJob.status,
        resumeFileId: updatedJob.resumeFileId,
        resumeFileName: updatedJob.resumeFileName,
        learningUsed: updatedJob.learningUsed,
        emailSubject: updatedJob.emailSubject,
        emailBody: updatedJob.emailBody,
      })
    );
  }

  return updatedJob;
}

async function main(): Promise<void> {
  const shortId = process.argv[2]?.trim();
  const rawMode = process.argv[3]?.trim() ?? 'tailor';
  const mode: TailorMode = rawMode === 'no_learning' ? 'no_learning' : 'tailor';

  if (!shortId) {
    throw new Error('Usage: npm run tailor -- <shortId> [tailor|no_learning]');
  }

  const cfg = loadConfig('phase1');
  if (!cfg.TELEGRAM_BOT_TOKEN || !cfg.TELEGRAM_CHAT_ID || !cfg.GEMINI_API_KEY) {
    throw new Error(
      'TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, and GEMINI_API_KEY are required for tailorRun'
    );
  }

  const notion = createNotionClient(cfg.NOTION_TOKEN);

  try {
    const job = await findByShortId(notion, cfg.NOTION_JOBS_DB_ID, shortId);
    if (!job || !job.notionPageId) {
      throw new Error(`Job not found for shortId=${shortId}`);
    }

    const jdText =
      job.description || (await readJdFromPageBody(notion, job.notionPageId));
    if (!jdText.trim()) {
      throw new Error(`No JD found for shortId=${shortId}`);
    }

    const profileRaw = await fs.readFile(
      path.resolve(process.cwd(), 'data/master_profile.json'),
      'utf8'
    );
    const profile = JSON.parse(profileRaw) as MasterProfile;
    const template = await fs.readFile(
      path.resolve(process.cwd(), 'data/resume_template.tex'),
      'utf8'
    );

    const geminiCaller = createGeminiCaller(cfg.GEMINI_API_KEY, cfg.GEMINI_MODEL);

    await buildAndSendTailoredResume(job, jdText, mode, {
      notion,
      jobsDbId: cfg.NOTION_JOBS_DB_ID,
      telegramToken: cfg.TELEGRAM_BOT_TOKEN,
      telegramChatId: cfg.TELEGRAM_CHAT_ID,
      geminiCaller,
      profile,
      template,
      maxLearningSkills: cfg.MAX_LEARNING_SKILLS,
      draftEmail: (j, p) => generateEmailDraft(geminiCaller, j, p),
    });

    console.log(`[tailorRun] Built and sent PDF for shortId=${shortId} (${mode})`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await sendMessage(
      cfg.TELEGRAM_BOT_TOKEN,
      cfg.TELEGRAM_CHAT_ID,
      `Resume tailor failed for ${shortId}: ${msg}`
    );
    throw err;
  }
}

if (process.argv[1]?.endsWith('tailorRun.ts') || process.argv[1]?.endsWith('tailorRun.js')) {
  main().catch((err) => {
    console.error('[tailorRun] Failed:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
