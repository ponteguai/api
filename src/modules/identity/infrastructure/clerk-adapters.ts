import { createClerkClient, verifyToken } from '@clerk/backend';
import { Webhook } from 'svix';
import { UnauthenticatedError, UnavailableError } from '../../../shared/domain/errors';
import type { ClerkUserDirectory, PlatformAdminChecker, TokenVerifier } from '../application/ports';
import { isClerkAdmin } from '../domain/clerk-role';
import type { ClerkUserData } from '../domain/identity';
import { fromClerkApiUser } from './clerk-user-mapper';

export interface ClerkTokenVerifierOptions {
  secretKey: string;
  /** PEM public key: verifies tokens without calling Clerk (networkless). */
  jwtKey?: string;
  /** Frontend origins allowed in the token's `azp` claim. */
  authorizedParties?: string[];
}

export class ClerkTokenVerifier implements TokenVerifier {
  constructor(private readonly options: ClerkTokenVerifierOptions) {}

  async verify(token: string): Promise<{ clerkUserId: string }> {
    try {
      // Clerk's token types do not resolve under moduleResolution "node10"; only the subject is read
      const payload = (await verifyToken(token, {
        secretKey: this.options.secretKey,
        jwtKey: this.options.jwtKey,
        authorizedParties: this.options.authorizedParties,
      })) as { sub?: string } | undefined;
      if (!payload?.sub) throw new Error('token without subject');
      return { clerkUserId: payload.sub };
    } catch {
      throw new UnauthenticatedError('Invalid or expired session token');
    }
  }
}

export class ClerkApiUserDirectory implements ClerkUserDirectory {
  private readonly client;

  constructor(secretKey: string, apiUrl?: string) {
    this.client = createClerkClient({ secretKey, ...(apiUrl ? { apiUrl } : {}) });
  }

  async fetch(clerkUserId: string): Promise<ClerkUserData | null> {
    try {
      return fromClerkApiUser(await this.client.users.getUser(clerkUserId));
    } catch (error) {
      if ((error as { status?: number }).status === 404) return null;
      throw error;
    }
  }
}

export const PLATFORM_ADMIN_CACHE_TTL_MS = 30_000;
export const PLATFORM_ADMIN_LOOKUP_TIMEOUT_MS = 3_000;
const WARN_EVERY_MS = 60_000;
const CLERK_USER_ID = /^[A-Za-z0-9_-]{1,100}$/;

export interface ClerkPlatformAdminCheckerOptions {
  secretKey: string;
  /** Clerk Backend API base URL (tests point it at a fake); Clerk's own when absent. */
  apiUrl?: string | undefined;
  ttlMs?: number;
  timeoutMs?: number;
  /** Upper bound of remembered users (oldest answers are dropped first). */
  maxEntries?: number;
  now?: () => number;
  warn?: (message: string) => void;
  /** The Backend API call, `GET /v1/users/:id` in production; replaceable in tests. null = Clerk has no such user. */
  getUser?: (clerkUserId: string) => Promise<{ publicMetadata?: unknown } | null>;
}

/**
 * Platform admin = the signed-in Clerk user has `publicMetadata.role === "admin"`. Only the user id (already proven by the
 * verified session token) goes in: the role is read from Clerk's Backend API, never from the token, a header or
 * `unsafeMetadata`. Answers are cached per user for 30 s, positive and negative, so granting or revoking the role takes
 * effect within 30 s without a redeploy. FAIL CLOSED: a Clerk error, a 429 or a lookup slower than 3 s throws
 * UnavailableError (HTTP 503), never grants, and is not cached.
 */
export class ClerkPlatformAdminChecker implements PlatformAdminChecker {
  private readonly cache = new Map<string, { admin: boolean; expiresAt: number }>();
  private readonly inFlight = new Map<string, Promise<boolean>>();
  private readonly ttlMs: number;
  private readonly timeoutMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly warn: (message: string) => void;
  private readonly getUser: (clerkUserId: string) => Promise<{ publicMetadata?: unknown } | null>;
  private lastWarnAt = Number.NEGATIVE_INFINITY;

  constructor(options: ClerkPlatformAdminCheckerOptions) {
    this.ttlMs = options.ttlMs ?? PLATFORM_ADMIN_CACHE_TTL_MS;
    this.timeoutMs = options.timeoutMs ?? PLATFORM_ADMIN_LOOKUP_TIMEOUT_MS;
    this.maxEntries = options.maxEntries ?? 1_000;
    this.now = options.now ?? Date.now;
    this.warn = options.warn ?? (() => undefined);
    this.getUser =
      options.getUser ??
      ((() => {
        const client = createClerkClient({ secretKey: options.secretKey, ...(options.apiUrl ? { apiUrl: options.apiUrl } : {}) });
        return async (clerkUserId: string) => {
          try {
            return await client.users.getUser(clerkUserId);
          } catch (error) {
            if ((error as { status?: number }).status === 404) return null;
            throw error;
          }
        };
      })());
  }

  async isPlatformAdmin(clerkUserId: string): Promise<boolean> {
    if (!CLERK_USER_ID.test(clerkUserId)) return false;
    const cached = this.cache.get(clerkUserId);
    if (cached && cached.expiresAt > this.now()) return cached.admin;

    // Concurrent requests of one user share a single Clerk call
    const running = this.inFlight.get(clerkUserId);
    if (running) return running;
    const lookup = this.lookup(clerkUserId).finally(() => this.inFlight.delete(clerkUserId));
    this.inFlight.set(clerkUserId, lookup);
    return lookup;
  }

  private async lookup(clerkUserId: string): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${this.timeoutMs} ms`)), this.timeoutMs);
      });
      const user = await Promise.race([this.getUser(clerkUserId), timeout]);
      const admin = isClerkAdmin(user);
      this.remember(clerkUserId, admin);
      return admin;
    } catch (error) {
      this.warnThrottled(error);
      throw new UnavailableError('Could not verify platform admin access right now: try again shortly');
    } finally {
      clearTimeout(timer);
    }
  }

  private remember(clerkUserId: string, admin: boolean): void {
    const at = this.now();
    if (this.cache.size >= this.maxEntries) {
      for (const [key, entry] of this.cache) if (entry.expiresAt <= at) this.cache.delete(key);
      while (this.cache.size >= this.maxEntries) this.cache.delete(this.cache.keys().next().value!);
    }
    this.cache.delete(clerkUserId);
    this.cache.set(clerkUserId, { admin, expiresAt: at + this.ttlMs });
  }

  private warnThrottled(error: unknown): void {
    const at = this.now();
    if (at - this.lastWarnAt < WARN_EVERY_MS) return;
    this.lastWarnAt = at;
    const status = (error as { status?: unknown }).status;
    const detail = typeof status === 'number' ? `HTTP ${status}` : error instanceof Error ? error.message.slice(0, 120) : 'unknown error';
    this.warn(`Platform admin check denied: the Clerk user lookup failed (${detail}). Admin routes answer 503 until it recovers`);
  }
}

export interface ClerkWebhookEvent {
  type: string;
  data: unknown;
}

export class ClerkWebhookVerifier {
  private readonly webhook: Webhook;

  constructor(signingSecret: string) {
    this.webhook = new Webhook(signingSecret);
  }

  verify(rawBody: string | Buffer, headers: { id?: string; timestamp?: string; signature?: string }): ClerkWebhookEvent {
    try {
      this.webhook.verify(rawBody, {
        'svix-id': headers.id ?? '',
        'svix-timestamp': headers.timestamp ?? '',
        'svix-signature': headers.signature ?? '',
      });
      // The signature covers the exact bytes, so parsing happens only after it is verified
      const event = JSON.parse(rawBody.toString('utf8')) as ClerkWebhookEvent | null;
      if (typeof event?.type !== 'string') throw new Error('malformed event');
      return event;
    } catch {
      throw new UnauthenticatedError('Invalid webhook signature');
    }
  }
}
