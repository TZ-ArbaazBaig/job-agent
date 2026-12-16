import dotenv from 'dotenv';
import { z } from 'zod';

export type RuntimeMode = 'phase1' | 'actions' | 'webhook';

const optionalNonEmpty = z
  .string()
  .optional()
  .transform((val) => (val && val.trim().length > 0 ? val.trim() : undefined));

const envBoolean = z
  .string()
  .optional()
  .transform((val) => {
    if (!val || val.trim() === '') return true;
    const normalized = val.trim().toLowerCase();
    if (normalized === 'true' || normalized === '1') return true;
    if (normalized === 'false' || normalized === '0') return false;
    throw new Error(`Invalid boolean value: ${val}`);
  });

const envInt = (defaultValue: number, min = 0) =>
  z
    .string()
    .optional()
    .transform((val) => {
      if (!val || val.trim() === '') return defaultValue;
      const parsed = Number(val);
      if (!Number.isInteger(parsed) || parsed < min) {
        throw new Error(`Expected integer >= ${min}, got "${val}"`);
      }
      return parsed;
    });

const baseSchema = z.object({
  NOTION_TOKEN: z.string().trim().min(1, 'NOTION_TOKEN is required'),
  NOTION_JOBS_DB_ID: z.string().trim().min(1, 'NOTION_JOBS_DB_ID is required'),
  NOTION_STATE_DB_ID: z.string().trim().min(1, 'NOTION_STATE_DB_ID is required'),

  TELEGRAM_BOT_TOKEN: optionalNonEmpty,
  TELEGRAM_CHAT_ID: optionalNonEmpty,
  TELEGRAM_WEBHOOK_SECRET: optionalNonEmpty,

  GOOGLE_CLIENT_ID: optionalNonEmpty,
  GOOGLE_CLIENT_SECRET: optionalNonEmpty,
  GOOGLE_REFRESH_TOKEN: optionalNonEmpty,

  GEMINI_API_KEY: optionalNonEmpty,
  GEMINI_MODEL: optionalNonEmpty.default('gemini-3.5-flash-lite'),
  ADZUNA_APP_ID: optionalNonEmpty,
  ADZUNA_APP_KEY: optionalNonEmpty,
  JOOBLE_API_KEY: optionalNonEmpty,
  JOOBLE_IN_API_KEY: optionalNonEmpty,
  JOOBLE_AE_API_KEY: optionalNonEmpty,

  UPSTASH_REDIS_REST_URL: optionalNonEmpty,
  UPSTASH_REDIS_REST_TOKEN: optionalNonEmpty,
  DISPATCH_TOKEN: optionalNonEmpty,
  GITHUB_DISPATCH_TOKEN: optionalNonEmpty,
  REPO: optionalNonEmpty,
  GITHUB_REPO: optionalNonEmpty,

  MIN_SCORE: envInt(70, 0),
  MAX_LEARNING_SKILLS: envInt(3, 0),
  MAX_TAILOR_PER_RUN: envInt(8, 1),
  DAILY_SEND_CAP: envInt(15, 1),
  DEDUPE_WINDOW_DAYS: envInt(90, 1),
  TIMEZONE: z.string().trim().min(1).default('Asia/Kolkata'),
  DRY_RUN: envBoolean,
});

export type AppConfig = z.infer<typeof baseSchema>;

/**
 * Loads and validates environment variables for the requested runtime mode.
 * Fails fast with clear, field-level error messages without printing secret values.
 */
export function loadConfig(
  mode: RuntimeMode = 'phase1',
  envSource: Record<string, string | undefined> = process.env
): AppConfig {
  if (envSource === process.env) {
    dotenv.config();
  }

  const parsed = baseSchema.safeParse(envSource);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || 'env'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid environment configuration: ${issues}`);
  }

  const cfg = parsed.data;
  const missing: string[] = [];

  if (mode === 'actions') {
    for (const key of [
      'TELEGRAM_BOT_TOKEN',
      'TELEGRAM_CHAT_ID',
      'GOOGLE_CLIENT_ID',
      'GOOGLE_CLIENT_SECRET',
      'GOOGLE_REFRESH_TOKEN',
      'GEMINI_API_KEY',
    ] as const) {
      if (!cfg[key]) missing.push(key);
    }
  }

  if (mode === 'webhook') {
    for (const key of [
      'TELEGRAM_BOT_TOKEN',
      'TELEGRAM_CHAT_ID',
      'TELEGRAM_WEBHOOK_SECRET',
    ] as const) {
      if (!cfg[key]) missing.push(key);
    }
    if (!cfg.DISPATCH_TOKEN && !cfg.GITHUB_DISPATCH_TOKEN) {
      missing.push('DISPATCH_TOKEN (or GITHUB_DISPATCH_TOKEN)');
    }
    if (!cfg.REPO && !cfg.GITHUB_REPO) {
      missing.push('REPO (or GITHUB_REPO)');
    }
  }

  if (missing.length > 0) {
    throw new Error(
      `Missing required environment variables for ${mode} mode: ${missing.join(', ')}`
    );
  }

  return cfg;
}
