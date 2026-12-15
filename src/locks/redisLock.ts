export interface RedisLockConfig {
  url?: string;
  token?: string;
}

/**
 * Acquires an atomic mutex in Upstash Redis via REST `SET key 1 NX EX ttlSeconds`.
 * Returns true if the lock was acquired, false if already held.
 * Falls back to true with a warning when Upstash credentials are not configured.
 */
export async function acquireLock(
  key: string,
  ttlSeconds: number,
  config: RedisLockConfig = {}
): Promise<boolean> {
  if (!config.url || !config.token) {
    console.warn(`[redisLock] Upstash not configured; skipping atomic lock for ${key}`);
    return true;
  }

  const baseUrl = config.url.replace(/\/+$/, '');
  const endpoint = `${baseUrl}/set/${encodeURIComponent(key)}/1/NX/EX/${ttlSeconds}`;

  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.token}`,
    },
  });

  if (!res.ok) {
    throw new Error(`Upstash lock request failed (${res.status}) for ${key}`);
  }

  const data = (await res.json()) as { result?: string | null };
  return data.result === 'OK';
}
