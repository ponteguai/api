export interface RateLimitDecision {
  allowed: boolean;
  /** Hits recorded in the current window, this one included. */
  count: number;
  /** How long until the window resets (0 when allowed). */
  retryAfterSeconds: number;
}

/**
 * Fixed-window counters shared by every limiter. `key` already carries the limiter name and the subject (IP, tenant).
 * Implementations must be atomic: two instances consuming the same key never lose an increment.
 */
export interface RateLimitStore {
  consume(key: string, limit: number, windowMs: number): Promise<RateLimitDecision>;
}

export const RATE_LIMIT_STORE = Symbol('RateLimitStore');
