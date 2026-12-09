/** Who is on the other side of an MCP connection, once their OAuth access token has been verified. */
export interface VerifiedMcpToken {
  /** The Clerk user id (the token's subject). It identifies a person, never a company. */
  userId: string;
  /** The OAuth client the user authorized (Claude, Cursor, ...). */
  clientId: string;
  scopes: string[];
  /** Seconds since the epoch, when the token says so. */
  expiresAt?: number;
}

export type McpTokenVerification =
  | { ok: true; token: VerifiedMcpToken }
  /** The token is missing, malformed, expired, issued to another audience or revoked: the client must (re)authorize. 401 + challenge. */
  | { ok: false; kind: 'invalid'; description: string }
  /** The token could not be checked at all (identity provider down, throttled): not the client's fault. 429/5xx without a challenge. */
  | { ok: false; kind: 'unavailable'; status: 429 | 500 | 502 | 503 | 504 };

/**
 * Verifies an OAuth access token presented to the MCP endpoint. The adapter must check signature/expiry/revocation and
 * that the token was issued for THIS resource (audience); production uses Clerk, tests a fake.
 */
export interface McpTokenVerifier {
  verify(accessToken: string): Promise<McpTokenVerification>;
}

export const MCP_TOKEN_VERIFIER = Symbol('McpTokenVerifier');
