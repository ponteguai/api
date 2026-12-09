import { createHmac, createSign } from 'node:crypto';

const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');

/** Header category Clerk puts on session tokens; the API refuses JWTs without it. */
const SESSION_TOKEN_CATEGORY = 'cl_B7d4PD111AAA';

export interface TokenOptions {
  /** Frontend origin (`azp`), must be listed in the API's CLERK_AUTHORIZED_PARTIES. */
  authorizedParty: string;
  ttlSeconds?: number;
}

/** Mints a Clerk-style RS256 session token, verified by the API networklessly through CLERK_JWT_KEY. */
export function mintSessionToken(privateKeyPem: string, clerkUserId: string, options: TokenOptions): string {
  const now = Math.floor(Date.now() / 1000);
  const claims = { sub: clerkUserId, azp: options.authorizedParty, iat: now - 10, nbf: now - 10, exp: now + (options.ttlSeconds ?? 12 * 3600) };
  const input = `${b64({ alg: 'RS256', typ: 'JWT', kid: 'ins_e2e', cat: SESSION_TOKEN_CATEGORY })}.${b64(claims)}`;
  const signature = createSign('RSA-SHA256').update(input).sign(privateKeyPem).toString('base64url');
  return `${input}.${signature}`;
}

/** Signs a Clerk webhook the way svix does (`whsec_<base64 key>`), so users can be provisioned without Clerk. */
export function signWebhook(secret: string, id: string, body: string, at = new Date()): { id: string; timestamp: string; signature: string } {
  const timestamp = String(Math.floor(at.getTime() / 1000));
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  const signature = createHmac('sha256', key).update(`${id}.${timestamp}.${body}`).digest('base64');
  return { id, timestamp, signature: `v1,${signature}` };
}
