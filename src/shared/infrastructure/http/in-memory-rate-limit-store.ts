import type { RateLimitDecision, RateLimitStore } from '../../application/rate-limit-store.port';

/** Fixed-window counters in process memory: exact for one instance, independent per instance when scaled out. */
export class InMemoryRateLimitStore implements RateLimitStore {
  private readonly windows = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly maxKeys = 10_000,
    private readonly now: () => number = Date.now,
  ) {}

  consume(key: string, limit: number, windowMs: number): Promise<RateLimitDecision> {
    const now = this.now();
    const current = this.windows.get(key);
    if (!current || current.resetAt <= now) {
      this.makeRoom(now);
      this.windows.set(key, { count: 1, resetAt: now + windowMs });
      return Promise.resolve({ allowed: limit >= 1, count: 1, retryAfterSeconds: limit >= 1 ? 0 : Math.ceil(windowMs / 1000) });
    }
    current.count += 1;
    const allowed = current.count <= limit;
    return Promise.resolve({ allowed, count: current.count, retryAfterSeconds: allowed ? 0 : Math.ceil((current.resetAt - now) / 1000) });
  }

  // Bounds memory under attack: expired windows go first, then the oldest keys
  private makeRoom(now: number): void {
    if (this.windows.size < this.maxKeys) return;
    for (const [key, window] of this.windows) if (window.resetAt <= now) this.windows.delete(key);
    while (this.windows.size >= this.maxKeys) {
      const oldest = this.windows.keys().next().value;
      if (oldest === undefined) break;
      this.windows.delete(oldest);
    }
  }
}
