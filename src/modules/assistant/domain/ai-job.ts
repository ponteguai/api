export const AI_JOB_STATUSES = ['queued', 'running', 'done', 'failed', 'dead'] as const;
export type AiJobStatus = (typeof AI_JOB_STATUSES)[number];

/** A claimed job, as the worker sees it. */
export interface AiJob {
  id: string;
  tenantId: string;
  conversationId: string;
  /** Includes the attempt in progress. */
  attempts: number;
  maxAttempts: number;
  lockedBy: string;
}

/**
 * A customer who keeps typing keeps pushing the job back (debounce), but never further than this after the job was
 * first queued, so a long monologue is answered anyway.
 */
export const MAX_DEBOUNCE_WAIT_MS = 120_000;

/** Exponential backoff with "equal jitter": the delay doubles per attempt up to a cap, and lands in [delay/2, delay]. */
export function retryDelayMs(attempt: number, baseMs: number, maxMs: number, random: () => number = Math.random): number {
  const exponent = Math.max(0, Math.min(attempt - 1, 30));
  const ceiling = Math.min(maxMs, baseMs * 2 ** exponent);
  return Math.round(ceiling / 2 + random() * (ceiling / 2));
}

/** Short, single-line description of a failure for `last_error`: no stack, no phone numbers or long numeric ids. */
export function describeJobError(error: unknown): string {
  const text = error instanceof Error ? `${error.name}: ${error.message}` : 'unknown error';
  return text.replace(/\s+/g, ' ').replace(/\d{8,}/g, '#').slice(0, 500);
}

/** Providers count rate limits per minute: retrying sooner only burns attempts. */
export const RATE_LIMIT_RETRY_MS = 60_000;

/** The language model (or its gateway) refused because of a rate limit ("Rate limit exceeded", HTTP 429, "Too Many Requests"). */
export function isRateLimitError(error: unknown): boolean {
  return error instanceof Error && /rate.?limit|too many requests|\b429\b/i.test(error.message);
}

export type FailureOutcome = 'retry' | 'dead' | 'superseded' | 'lost';
