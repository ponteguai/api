import { createClerkClient } from '@clerk/backend';
import type { McpTokenVerification, McpTokenVerifier } from '../application/ports';

/** The part of Clerk's backend client the adapter uses (so tests can pass a fake that answers like Clerk does). */
export interface ClerkOAuthClient {
  authenticateRequest(
    request: Request,
    options: { acceptsToken: 'oauth_token'; audience: string | string[] },
  ): Promise<{ isAuthenticated: boolean; reason?: string | null; message?: string | null; toAuth(): unknown }>;
}

interface OAuthAuthObject {
  userId?: string | null;
  subject?: string | null;
  clientId?: string | null;
  scopes?: string[] | null;
}

/**
 * Clerk reports a token it could not check (its API is down or throttling, our secret key was refused) with these reasons;
 * every other refusal means the token itself is bad. Unavailable must never look like "log in again": the client would
 * discard a perfectly good token.
 */
const OUTAGE_REASONS = new Set(['unexpected-error', 'secret-key-invalid', 'remote-jwk-failed-to-load', 'jwk-failed-to-resolve', 'jwk-remote-failed-to-load']);

const MAX_TOKEN_LENGTH = 8_192;

/**
 * Verifies the OAuth access tokens Clerk issues to MCP clients (JWT or opaque): signature, expiry, revocation and that the
 * audience is THIS resource (`audience`), so a token minted for another API or another MCP server is useless here.
 */
export class ClerkMcpTokenVerifier implements McpTokenVerifier {
  constructor(
    private readonly options: { client: ClerkOAuthClient; resourceUrl: string },
  ) {}

  async verify(accessToken: string): Promise<McpTokenVerification> {
    if (!accessToken || accessToken.length > MAX_TOKEN_LENGTH) return { ok: false, kind: 'invalid', description: 'The access token is malformed.' };
    try {
      // Clerk reads the token from the Authorization header of a standard Request
      const request = new Request(this.options.resourceUrl, { headers: { authorization: `Bearer ${accessToken}` } });
      const state = await this.options.client.authenticateRequest(request, { acceptsToken: 'oauth_token', audience: this.options.resourceUrl });
      if (!state.isAuthenticated) {
        if (state.reason && OUTAGE_REASONS.has(state.reason)) return { ok: false, kind: 'unavailable', status: 503 };
        return { ok: false, kind: 'invalid', description: 'The access token is invalid, expired or was issued for another resource.' };
      }
      const auth = state.toAuth() as OAuthAuthObject | null;
      const userId = auth?.userId ?? auth?.subject ?? null;
      // A machine token without a user (e.g. an M2M token) has no one to act for
      if (!userId) return { ok: false, kind: 'invalid', description: 'The access token does not identify a user.' };
      return { ok: true, token: { userId, clientId: auth?.clientId ?? 'unknown', scopes: auth?.scopes ?? [] } };
    } catch (error) {
      // A thrown error is the identity provider failing (network, 5xx, throttling), never a verdict on the token
      const status = (error as { status?: number } | null)?.status;
      return { ok: false, kind: 'unavailable', status: status === 429 ? 429 : 503 };
    }
  }
}

/** The real client: one per process, created with both keys so the audience check is reliable. */
export function createClerkOAuthClient(keys: { secretKey: string; publishableKey: string }): ClerkOAuthClient {
  return createClerkClient({ secretKey: keys.secretKey, publishableKey: keys.publishableKey });
}
