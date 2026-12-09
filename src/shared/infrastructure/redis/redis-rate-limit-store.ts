import { createHash } from 'node:crypto';
import type { RateLimitDecision, RateLimitStore } from '../../application/rate-limit-store.port';

/** The only Redis command the store needs; satisfied by ioredis and by test fakes. */
export interface RedisScriptRunner {
  eval(script: string, numberOfKeys: number, ...args: string[]): Promise<unknown>;
}

// Atomic: the increment and its expiry happen in one step, so a crash can never leave a counter without a TTL that
// would block a client forever. The PTTL check also heals a key that lost its TTL (e.g. restored from a snapshot).
const CONSUME_SCRIPT = `
local count = redis.call('INCR', KEYS[1])
local ttl = redis.call('PTTL', KEYS[1])
if count == 1 or ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return { count, ttl }
`;

export class RateLimitStoreUnavailableError extends Error {
  constructor(message = 'Rate limit store unavailable') {
    super(message);
    this.name = 'RateLimitStoreUnavailableError';
  }
}

export interface RedisRateLimitStoreOptions {
  /** Prepended to every key, so several environments can share one Redis. */
  keyPrefix?: string;
  /** Consecutive failures that open the circuit (calls then fail immediately instead of waiting for timeouts). */
  failureThreshold?: number;
  /** How long the circuit stays open before the next attempt. */
  cooldownMs?: number;
  now?: () => number;
}

export class RedisRateLimitStore implements RateLimitStore {
  private readonly prefix: string;
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly now: () => number;
  private consecutiveFailures = 0;
  private openUntil = 0;

  constructor(
    private readonly redis: RedisScriptRunner,
    options: RedisRateLimitStoreOptions = {},
  ) {
    this.prefix = options.keyPrefix ?? 'ponteguai:';
    this.failureThreshold = options.failureThreshold ?? 3;
    this.cooldownMs = options.cooldownMs ?? 5_000;
    this.now = options.now ?? Date.now;
  }

  async consume(key: string, limit: number, windowMs: number): Promise<RateLimitDecision> {
    if (this.now() < this.openUntil) throw new RateLimitStoreUnavailableError('Rate limit store circuit is open');

    let reply: unknown;
    try {
      reply = await this.redis.eval(CONSUME_SCRIPT, 1, this.redisKey(key), String(Math.max(1, Math.floor(windowMs))));
    } catch (cause) {
      this.consecutiveFailures += 1;
      if (this.consecutiveFailures >= this.failureThreshold) this.openUntil = this.now() + this.cooldownMs;
      throw new RateLimitStoreUnavailableError(`Redis rate limit call failed${cause instanceof Error ? ` (${cause.name})` : ''}`);
    }
    this.consecutiveFailures = 0;

    if (!Array.isArray(reply) || typeof reply[0] !== 'number' || typeof reply[1] !== 'number') {
      throw new RateLimitStoreUnavailableError('Unexpected reply from Redis');
    }
    const [count, ttlMs] = reply as [number, number];
    const allowed = count <= limit;
    return { allowed, count, retryAfterSeconds: allowed ? 0 : Math.max(1, Math.ceil(ttlMs / 1000)) };
  }

  private redisKey(key: string): string {
    // Keys carry client-controlled parts: bound their size
    const safe = key.length > 200 ? createHash('sha256').update(key).digest('hex') : key;
    return `${this.prefix}rl:${safe}`;
  }
}
