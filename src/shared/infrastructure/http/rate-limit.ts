import { type CanActivate, type ExecutionContext, HttpException, Inject, Injectable, Logger } from '@nestjs/common';
import type { Request, Response } from 'express';
import { RATE_LIMIT_STORE, type RateLimitStore } from '../../application/rate-limit-store.port';
import { UnavailableError } from '../../domain/errors';
import { clientIpOf, frontendBucketLimitOf } from './trusted-frontend';

/**
 * What a limiter does when its store (Redis) cannot answer:
 * - `open`: let the request through. For read endpoints, where an outage of Redis must not take the storefront down;
 *   the worst case is a burst of reads that the database and the CDN absorb.
 * - `closed`: refuse the request (503). For endpoints that create orders, call a payment gateway or cost money (LLM):
 *   without a working counter an attacker could spend the tenant's gateway quota or our model budget unchecked.
 */
export type StoreFailureMode = 'open' | 'closed';

export interface LimiterLogger {
  error(message: string): void;
}

export interface RateLimiterOptions {
  /** Namespaces the counters in the shared store: limiters with different names never share a counter. */
  name: string;
  limit: number;
  windowMs: number;
  onStoreError: StoreFailureMode;
  logger?: LimiterLogger;
  now?: () => number;
  /** Store failures are logged at most once per interval (the rest are counted). */
  logIntervalMs?: number;
}

export interface LimitResult {
  allowed: boolean;
  retryAfterSeconds: number;
  /** The store failed, so `allowed` comes from the failure policy rather than from a counter. */
  degraded: boolean;
}

const FAIL_CLOSED_RETRY_SECONDS = 5;

/** One named limit over a RateLimitStore (in-memory or Redis), with an explicit failure policy. */
export class RateLimiter {
  private readonly logger: LimiterLogger;
  private readonly now: () => number;
  private readonly logIntervalMs: number;
  private lastLog = Number.NEGATIVE_INFINITY;
  private suppressed = 0;

  constructor(
    private readonly store: RateLimitStore,
    private readonly options: RateLimiterOptions,
  ) {
    this.logger = options.logger ?? new Logger(`RateLimit:${options.name}`);
    this.now = options.now ?? Date.now;
    this.logIntervalMs = options.logIntervalMs ?? 60_000;
  }

  async consume(subject: string): Promise<LimitResult> {
    try {
      const decision = await this.store.consume(`${this.options.name}:${subject}`, this.options.limit, this.options.windowMs);
      return { allowed: decision.allowed, retryAfterSeconds: decision.retryAfterSeconds, degraded: false };
    } catch (error) {
      this.reportFailure(error);
      return this.options.onStoreError === 'open'
        ? { allowed: true, retryAfterSeconds: 0, degraded: true }
        : { allowed: false, retryAfterSeconds: FAIL_CLOSED_RETRY_SECONDS, degraded: true };
    }
  }

  private reportFailure(error: unknown): void {
    const now = this.now();
    if (now - this.lastLog < this.logIntervalMs) {
      this.suppressed += 1;
      return;
    }
    const more = this.suppressed > 0 ? ` (${this.suppressed} similar errors suppressed)` : '';
    this.lastLog = now;
    this.suppressed = 0;
    // Only the error class: the message may carry connection details
    this.logger.error(
      `rate limit store unavailable (${error instanceof Error ? error.name : 'unknown error'}); limiter "${this.options.name}" fails ${this.options.onStoreError}${more}`,
    );
  }
}

/**
 * Builds a guard that throttles per client IP (see TRUST_PROXY_HOPS when behind proxies). With `frontendBucket`, a verified
 * trusted-frontend call that names no visitor is counted in one shared bucket (`<name>-frontend`) with the limit the
 * middleware attached to the request, instead of under the shared egress IP.
 */
function createRateLimitGuard(options: Omit<RateLimiterOptions, 'logger' | 'now' | 'logIntervalMs'>, frontendBucket = false) {
  @Injectable()
  class RateLimitGuard implements CanActivate {
    private readonly limiter: RateLimiter;
    private readonly frontendLimiters = new Map<number, RateLimiter>();

    constructor(@Inject(RATE_LIMIT_STORE) private readonly store: RateLimitStore) {
      this.limiter = new RateLimiter(store, options);
    }

    private limiterFor(request: Request): { limiter: RateLimiter; subject: string } {
      const frontendLimit = frontendBucket ? frontendBucketLimitOf(request) : undefined;
      if (frontendLimit === undefined) return { limiter: this.limiter, subject: clientIpOf(request) };
      let limiter = this.frontendLimiters.get(frontendLimit);
      if (!limiter) {
        limiter = new RateLimiter(this.store, { ...options, name: `${options.name}-frontend`, limit: frontendLimit });
        this.frontendLimiters.set(frontendLimit, limiter);
      }
      return { limiter, subject: 'trusted-frontend' };
    }

    async canActivate(context: ExecutionContext): Promise<boolean> {
      const request = context.switchToHttp().getRequest<Request>();
      const { limiter, subject } = this.limiterFor(request);
      const result = await limiter.consume(subject);
      if (result.allowed) return true;
      context.switchToHttp().getResponse<Response>().setHeader('Retry-After', String(result.retryAfterSeconds));
      if (result.degraded) throw new UnavailableError('This action is temporarily unavailable, try again in a moment');
      throw new HttpException('Too many requests', 429);
    }
  }
  return RateLimitGuard;
}

/** Unauthenticated read endpoints: fail open. The only guard that honours the trusted frontend's shared bucket. */
export const PublicRateLimitGuard = createRateLimitGuard({ name: 'public', limit: 120, windowMs: 60_000, onStoreError: 'open' }, true);
/** Endpoints that create data or call third parties without authentication: fail closed. */
export const CheckoutRateLimitGuard = createRateLimitGuard({ name: 'checkout', limit: 10, windowMs: 60_000, onStoreError: 'closed' });
/** Provider webhooks (carriers, ...): generous, authenticated by signature, so it fails open. */
export const WebhookRateLimitGuard = createRateLimitGuard({ name: 'webhook', limit: 600, windowMs: 60_000, onStoreError: 'open' });
/** Platform admin API: a handful of staff, so a modest ceiling per IP. Fails closed: it runs before authentication. */
export const AdminRateLimitGuard = createRateLimitGuard({ name: 'admin', limit: 120, windowMs: 60_000, onStoreError: 'closed' });
