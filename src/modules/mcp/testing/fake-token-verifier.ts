import { createHmac, timingSafeEqual } from 'node:crypto';
import type { McpTokenVerification, McpTokenVerifier, VerifiedMcpToken } from '../application/ports';

export interface FakeTokenClaims extends VerifiedMcpToken {
  /** Seconds since the epoch; a token past it is rejected like Clerk rejects an expired one. */
  expiresAt?: number;
  /** The resource the token was issued for; a token for another one is rejected like a wrong audience. */
  audience?: string;
}

/**
 * TEST ONLY. Verifies tokens signed with a shared secret (HMAC), so a script in one process can mint tokens that the API in
 * another process accepts. It exists to exercise the MCP server end to end without a Clerk account. Nothing selects it from
 * the environment: the production module only ever builds the Clerk adapter, and tests (or scripts/mcp-e2e) replace the
 * provider explicitly.
 */
export class FakeMcpTokenVerifier implements McpTokenVerifier {
  /** Set to make every verification look like an identity-provider outage. */
  outage: 429 | 503 | null = null;

  constructor(
    private readonly secret: string,
    private readonly resourceUrl: string,
    private readonly now: () => number = () => Date.now(),
  ) {}

  mint(claims: FakeTokenClaims): string {
    const payload = Buffer.from(JSON.stringify({ audience: this.resourceUrl, ...claims })).toString('base64url');
    return `${payload}.${this.sign(payload)}`;
  }

  async verify(accessToken: string): Promise<McpTokenVerification> {
    if (this.outage) return { ok: false, kind: 'unavailable', status: this.outage };
    const [payload, signature] = accessToken.split('.');
    if (!payload || !signature) return { ok: false, kind: 'invalid', description: 'malformed' };
    const expected = Buffer.from(this.sign(payload));
    const given = Buffer.from(signature);
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) return { ok: false, kind: 'invalid', description: 'bad signature' };
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as FakeTokenClaims;
    if (claims.audience !== this.resourceUrl) return { ok: false, kind: 'invalid', description: 'wrong audience' };
    if (claims.expiresAt !== undefined && claims.expiresAt * 1000 <= this.now()) return { ok: false, kind: 'invalid', description: 'expired' };
    return { ok: true, token: { userId: claims.userId, clientId: claims.clientId, scopes: claims.scopes } };
  }

  private sign(payload: string): string {
    return createHmac('sha256', this.secret).update(payload).digest('base64url');
  }
}
