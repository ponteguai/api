import { Redis } from 'ioredis';

export interface RedisSettings {
  REDIS_URL: string;
  REDIS_CONNECT_TIMEOUT_MS: number;
  REDIS_COMMAND_TIMEOUT_MS: number;
}

/** `redis://user:pass@host:6379/0` -> `redis://host:6379/0`: safe to print. */
export function redactRedisUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname === '/' ? '' : parsed.pathname}`;
  } catch {
    return 'redis://<invalid url>';
  }
}

/**
 * Fails fast on purpose: bounded connect and command timeouts, one retry per command and no offline queue, so a Redis
 * outage surfaces as quick errors (handled by each limiter's failure policy) instead of requests piling up.
 * `rediss://` URLs use TLS (certificates are verified).
 */
export function createRedisClient(settings: RedisSettings, onError: (message: string) => void): Redis {
  const client = new Redis(settings.REDIS_URL, {
    connectTimeout: settings.REDIS_CONNECT_TIMEOUT_MS,
    commandTimeout: settings.REDIS_COMMAND_TIMEOUT_MS,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    retryStrategy: (attempt) => Math.min(attempt * 200, 2_000),
  });
  let lastReport = 0;
  client.on('error', (error: Error) => {
    // ioredis emits on every failed reconnect: report at most once every 30 s
    const now = Date.now();
    if (now - lastReport < 30_000) return;
    lastReport = now;
    // Messages can embed the connection string: never print it with credentials
    onError(`Redis error (${error.name}): ${error.message.split(settings.REDIS_URL).join(redactRedisUrl(settings.REDIS_URL))}`);
  });
  return client;
}
