import type { NextFunction, Request, Response } from 'express';
import { RateLimiter } from '../../../shared/infrastructure/http/rate-limit';
import { clientIpOf } from '../../../shared/infrastructure/http/trusted-frontend';
import type { ResolvePublicCors } from '../application/cors-use-cases';

const ALLOWED_METHODS = 'GET, POST, OPTIONS';
const ALLOWED_HEADERS = 'Content-Type, Idempotency-Key';
const PREFLIGHT_MAX_AGE_SECONDS = '600';
const EXPOSED_HEADERS = 'Retry-After, X-Total-Count';

/** `/stores/<slug>/...` is scoped to that store; every other public route is not. */
export function slugOfPublicPath(path: string): string | null {
  const match = /^\/stores\/([^/]+)/.exec(path);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]!);
  } catch {
    return null;
  }
}

/**
 * CORS for `/public/*`, decided per request from the store the call is about (see ResolvePublicCors).
 * Mount it on the `/public` path. Requests from origins that are not allowed simply get no CORS headers.
 * Preflights bypass the route guards, so origin lookups are throttled here per client IP with the given limiter
 * (read-only work: configure it to fail open).
 */
export function publicCorsMiddleware(cors: ResolvePublicCors, limiter: RateLimiter) {
  async function handle(request: Request, response: Response, next: NextFunction): Promise<void> {
    // Responses differ by origin, so shared caches must key on it even for requests that carry none
    response.vary('Origin');
    const origin = request.header('origin');
    const preflight = request.method === 'OPTIONS';
    if (!origin) {
      next();
      return;
    }

    if (!(await limiter.consume(clientIpOf(request))).allowed) {
      if (preflight) response.status(429).end();
      else next();
      return;
    }

    const allowed = await cors.allowedOrigin(origin, slugOfPublicPath(request.path)).catch(() => null); // a failed lookup must never open access
    if (allowed) {
      response.setHeader('Access-Control-Allow-Origin', allowed);
      response.setHeader('Access-Control-Expose-Headers', EXPOSED_HEADERS);
      if (preflight) {
        response.setHeader('Access-Control-Allow-Methods', ALLOWED_METHODS);
        response.setHeader('Access-Control-Allow-Headers', ALLOWED_HEADERS);
        response.setHeader('Access-Control-Max-Age', PREFLIGHT_MAX_AGE_SECONDS);
      }
    }
    if (preflight) response.status(204).end();
    else next();
  }

  return (request: Request, response: Response, next: NextFunction): void => {
    handle(request, response, next).catch(next);
  };
}
