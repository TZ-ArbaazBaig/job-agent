import { GoogleGenerativeAI } from '@google/generative-ai';
import type { ZodType, ZodTypeDef } from 'zod';

export interface GeminiCallOptions {
  timeoutMs?: number;
  maxRetries?: number;
  baseDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

export type GeminiRawCaller = (prompt: string) => Promise<string>;

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

function isRetryableError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /\b(429|500|502|503|504|rate limit|timeout|ECONNRESET|ETIMEDOUT)\b/i.test(
    msg
  );
}

/**
 * Strips optional markdown code fences and parses JSON strictly against a Zod schema.
 */
export function parseStrictJson<T>(
  rawText: string,
  schema: ZodType<T, ZodTypeDef, unknown>
): T {
  const trimmed = rawText.trim();
  const unfenced = trimmed
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  const parsed: unknown = JSON.parse(unfenced);
  return schema.parse(parsed);
}

/**
 * Creates a raw Gemini text generator bound to a model name.
 */
export function createGeminiCaller(
  apiKey: string,
  modelName = 'gemini-3.5-flash-lite'
): GeminiRawCaller {
  const genAI = new GoogleGenerativeAI(apiKey);
  const model = genAI.getGenerativeModel({
    model: modelName,
    generationConfig: {
      responseMimeType: 'application/json',
    },
  });

  return async (prompt: string): Promise<string> => {
    const result = await model.generateContent(prompt);
    return result.response.text();
  };
}

/**
 * Calls Gemini with a timeout, exponential backoff on 429/5xx, and strict Zod JSON parsing.
 */
export async function generateJsonWithRetry<T>(
  caller: GeminiRawCaller,
  prompt: string,
  schema: ZodType<T, ZodTypeDef, unknown>,
  options: GeminiCallOptions = {}
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const maxRetries = options.maxRetries ?? 2;
  const baseDelayMs = options.baseDelayMs ?? 1000;
  const sleep = options.sleep ?? defaultSleep;
  const random = options.random ?? Math.random;

  let lastError: unknown;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const rawText = await Promise.race([
        caller(prompt),
        new Promise<never>((_, reject) =>
          setTimeout(
            () => reject(new Error(`Gemini request timeout after ${timeoutMs}ms`)),
            timeoutMs
          )
        ),
      ]);

      return parseStrictJson(rawText, schema);
    } catch (err) {
      lastError = err;
      const isParseError =
        err instanceof SyntaxError ||
        (err instanceof Error && err.name === 'ZodError');
      const canRetry =
        attempt < maxRetries && (isRetryableError(err) || isParseError);

      if (!canRetry) {
        throw err;
      }

      const jitter = Math.floor(random() * 500);
      const delay = baseDelayMs * Math.pow(2, attempt) + jitter;
      await sleep(delay);
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error(String(lastError ?? 'Gemini call failed'));
}
