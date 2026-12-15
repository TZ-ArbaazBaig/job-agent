import { Client } from '@notionhq/client';

export interface NotionRateLimitOptions {
  minIntervalMs?: number;
  maxRetries?: number;
  baseDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  now?: () => number;
}

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

function isNotionRetryableError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const record = err as {
    status?: number;
    code?: string;
    message?: string;
  };
  if (record.status === 429 || (record.status !== undefined && record.status >= 500)) {
    return true;
  }
  if (record.code === 'rate_limited') return true;
  return typeof record.message === 'string' && /rate limited/i.test(record.message);
}

/**
 * Extracts Retry-After delay in milliseconds from a Notion API error, if present.
 */
export function parseRetryAfterMs(err: unknown): number | null {
  if (!err || typeof err !== 'object') return null;
  const headers = (err as { headers?: unknown }).headers;
  if (!headers || typeof headers !== 'object') return null;

  let raw: string | null | undefined;
  if ('get' in headers && typeof (headers as { get: unknown }).get === 'function') {
    raw = (headers as { get: (name: string) => string | null }).get('retry-after');
  } else {
    const rec = headers as Record<string, unknown>;
    const val = rec['retry-after'] ?? rec['Retry-After'];
    if (typeof val === 'string' || typeof val === 'number') {
      raw = String(val);
    }
  }

  if (!raw) return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.ceil(seconds * 1000);
  }
  return null;
}

/**
 * Creates a centralized rate-limited executor that paces Notion requests
 * and retries HTTP 429/5xx with bounded exponential backoff + jitter and Retry-After support.
 */
export function createNotionExecutor(options: NotionRateLimitOptions = {}) {
  const minIntervalMs = options.minIntervalMs ?? 400;
  const maxRetries = options.maxRetries ?? 5;
  const baseDelayMs = options.baseDelayMs ?? 2000;
  const sleep = options.sleep ?? defaultSleep;
  const random = options.random ?? Math.random;
  const now = options.now ?? Date.now;

  let queue: Promise<void> = Promise.resolve();
  let lastCallAt = 0;

  async function pace(): Promise<void> {
    if (minIntervalMs <= 0) return;
    const elapsed = now() - lastCallAt;
    if (elapsed < minIntervalMs) {
      await sleep(minIntervalMs - elapsed);
    }
    lastCallAt = now();
  }

  return function execute<T>(fn: () => Promise<T>): Promise<T> {
    const run = queue.then(async () => {
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        await pace();
        try {
          return await fn();
        } catch (err) {
          if (attempt >= maxRetries || !isNotionRetryableError(err)) {
            throw err;
          }

          const retryAfterMs = parseRetryAfterMs(err);
          const jitterMs = Math.floor(random() * 400);
          const backoffMs = baseDelayMs * Math.pow(2, attempt) + jitterMs;
          const waitMs =
            retryAfterMs !== null ? Math.max(retryAfterMs, backoffMs) : backoffMs;

          const errCode =
            typeof (err as { code?: unknown }).code === 'string'
              ? (err as { code: string }).code
              : typeof (err as { status?: unknown }).status === 'number'
                ? String((err as { status: number }).status)
                : 'unknown';

          console.warn('[notion] Retrying request after rate-limit/transient error', {
            attempt: attempt + 1,
            maxRetries,
            waitMs,
            retryAfterMs,
            code: errCode,
          });

          await sleep(waitMs);
        }
      }
      throw new Error('Notion retry loop exhausted');
    });

    queue = run.then(
      () => undefined,
      () => undefined
    );

    return run;
  };
}

/**
 * Wraps Notion SDK methods on a Client instance with centralized rate-limiting and 429 retries.
 */
export function wrapNotionClient(
  client: Client,
  options: NotionRateLimitOptions = {}
): Client {
  const execute = createNotionExecutor(options);

  const origQuery = client.databases.query.bind(client.databases);
  client.databases.query = ((...args: Parameters<typeof origQuery>) =>
    execute(() => origQuery(...args))) as typeof client.databases.query;

  const origCreate = client.pages.create.bind(client.pages);
  client.pages.create = ((...args: Parameters<typeof origCreate>) =>
    execute(() => origCreate(...args))) as typeof client.pages.create;

  const origUpdate = client.pages.update.bind(client.pages);
  client.pages.update = ((...args: Parameters<typeof origUpdate>) =>
    execute(() => origUpdate(...args))) as typeof client.pages.update;

  const origAppend = client.blocks.children.append.bind(client.blocks.children);
  client.blocks.children.append = ((...args: Parameters<typeof origAppend>) =>
    execute(() => origAppend(...args))) as typeof client.blocks.children.append;

  const origList = client.blocks.children.list.bind(client.blocks.children);
  client.blocks.children.list = ((...args: Parameters<typeof origList>) =>
    execute(() => origList(...args))) as typeof client.blocks.children.list;

  return client;
}

/**
 * Creates a Notion SDK client protected by centralized pacing and 429 retry handling.
 */
export function createNotionClient(
  token: string,
  options: NotionRateLimitOptions = {}
): Client {
  return wrapNotionClient(new Client({ auth: token }), options);
}
