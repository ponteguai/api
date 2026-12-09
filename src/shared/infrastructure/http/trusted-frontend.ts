import { createHash, timingSafeEqual } from 'node:crypto';
import { isIP, isIPv6 } from 'node:net';
import type { NextFunction, Request, Response } from 'express';

/** Sent by the trusted server-side frontend (the storefront on Vercel); never by browsers. */
export const FRONTEND_TOKEN_HEADER = 'x-frontend-token';
export const CLIENT_IP_HEADER = 'x-client-ip';

type RequestWithTrustedIp = Request & { trustedClientIp?: string; frontendBucketLimit?: number };

/** One IPv4 or IPv6 address (brackets tolerated), canonicalised so one visitor never gets two counters; anything else is null. */
export function parseClientIp(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim().replace(/^\[(.*)\]$/, '$1');
  if (value.length === 0 || value.length > 45 || value.includes('%') || isIP(value) === 0) return null;
  if (!isIPv6(value)) return value;
  const canonical = new URL(`http://[${value}]`).hostname.slice(1, -1);
  const mapped = /^::ffff:(?:(\d+\.\d+\.\d+\.\d+)|([0-9a-f]{1,4}):([0-9a-f]{1,4}))$/.exec(canonical);
  if (!mapped) return canonical;
  if (mapped[1]) return mapped[1];
  const high = parseInt(mapped[2]!, 16);
  const low = parseInt(mapped[3]!, 16);
  return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
}

const digest = (value: string) => createHash('sha256').update(value).digest();

/**
 * Mount on `/public` only. A request that carries `X-Frontend-Token` equal to the shared secret (timing-safe) is from the
 * trusted storefront server (shared egress IPs):
 * - with a valid `X-Client-Ip` it is rate limited by that visitor IP instead of the connection's;
 * - without one (calls made on no buyer's behalf, e.g. host resolution) read limiters count it in one shared "trusted frontend"
 *   bucket of `frontendLimitPerMinute` (see `PublicRateLimitGuard`); limiters that protect money or cost never use that bucket.
 * A missing or wrong token, or a malformed address, is ignored silently: the headers are never trusted on their own, and the
 * request is limited by its real socket/proxy IP like any other.
 */
export function trustedFrontendMiddleware(token: string, frontendLimitPerMinute: number) {
  const expected = digest(token);
  return (request: Request, _response: Response, next: NextFunction): void => {
    const supplied = request.headers[FRONTEND_TOKEN_HEADER];
    if (typeof supplied === 'string' && supplied.length > 0 && timingSafeEqual(digest(supplied), expected)) {
      const clientIp = parseClientIp(request.headers[CLIENT_IP_HEADER]);
      const marked = request as RequestWithTrustedIp;
      if (clientIp) marked.trustedClientIp = clientIp;
      else marked.frontendBucketLimit = frontendLimitPerMinute;
    }
    next();
  };
}

/** The shared per-minute allowance of a verified frontend call that names no visitor, or undefined when the call is not one. */
export function frontendBucketLimitOf(request: object): number | undefined {
  return (request as RequestWithTrustedIp).frontendBucketLimit;
}

/** The key per-IP limiters count by: the verified visitor IP of a trusted frontend, else the connection's (see TRUST_PROXY_HOPS). */
export function clientIpOf(request: Pick<Request, 'ip'>): string {
  return (request as RequestWithTrustedIp).trustedClientIp ?? request.ip ?? 'unknown';
}
