import assert from 'node:assert/strict';
import { createSign, generateKeyPairSync, randomBytes } from 'node:crypto';
import { describe, it } from 'node:test';
import { Webhook } from 'svix';
import { UnauthenticatedError } from '../../../shared/domain/errors';
import { ClerkTokenVerifier, ClerkWebhookVerifier } from './clerk-adapters';

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
const otherKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;

const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');

// Clerk session tokens carry this category in the JWT header; other JWTs (templates, machine tokens) are refused.
const SESSION_TOKEN_CATEGORY = 'cl_B7d4PD111AAA';

function sign(claims: Record<string, unknown>, key = privateKey, header: object = {}): string {
  const input = `${b64({ alg: 'RS256', typ: 'JWT', kid: 'ins_test', cat: SESSION_TOKEN_CATEGORY, ...header })}.${b64(claims)}`;
  const signature = createSign('RSA-SHA256').update(input).sign(key).toString('base64url');
  return `${input}.${signature}`;
}

const now = Math.floor(Date.now() / 1000);
const valid = { sub: 'user_abc', azp: 'https://app.example.com', iat: now - 10, nbf: now - 10, exp: now + 300 };

const verifier = new ClerkTokenVerifier({
  secretKey: 'sk_test_unused',
  jwtKey: publicPem,
  authorizedParties: ['https://app.example.com'],
});

describe('ClerkTokenVerifier (networkless)', () => {
  it('accepts a valid session token', async () => {
    assert.deepEqual(await verifier.verify(sign(valid)), { clerkUserId: 'user_abc' });
  });

  it('rejects expired tokens', async () => {
    await assert.rejects(verifier.verify(sign({ ...valid, exp: now - 120 })), UnauthenticatedError);
  });

  it('rejects tokens issued to an unauthorized frontend (azp)', async () => {
    await assert.rejects(verifier.verify(sign({ ...valid, azp: 'https://evil.example.com' })), UnauthenticatedError);
  });

  it('rejects tokens signed with another key, tampered tokens and garbage', async () => {
    await assert.rejects(verifier.verify(sign(valid, otherKey)), UnauthenticatedError);
    const [header, , signature] = sign(valid).split('.');
    await assert.rejects(verifier.verify(`${header}.${b64({ ...valid, sub: 'user_admin' })}.${signature}`), UnauthenticatedError);
    await assert.rejects(verifier.verify('not-a-jwt'), UnauthenticatedError);
    await assert.rejects(verifier.verify(''), UnauthenticatedError);
  });

  it('rejects tokens without a subject', async () => {
    const { sub: _sub, ...withoutSub } = valid;
    await assert.rejects(verifier.verify(sign(withoutSub)), UnauthenticatedError);
  });

  it('rejects JWTs that are not Clerk user tokens (e.g. machine tokens)', async () => {
    await assert.rejects(verifier.verify(sign(valid, privateKey, { cat: 'cl_B7d4PD333AAA' })), UnauthenticatedError);
  });
});

describe('ClerkWebhookVerifier', () => {
  const secret = `whsec_${randomBytes(24).toString('base64')}`;
  const webhookVerifier = new ClerkWebhookVerifier(secret);
  const payload = JSON.stringify({ type: 'user.created', data: { id: 'user_1' } });

  function headersFor(body: string, at = new Date()) {
    const id = `msg_${randomBytes(6).toString('hex')}`;
    return { id, timestamp: String(Math.floor(at.getTime() / 1000)), signature: new Webhook(secret).sign(id, at, body) };
  }

  it('accepts correctly signed payloads', () => {
    const event = webhookVerifier.verify(payload, headersFor(payload));
    assert.equal(event.type, 'user.created');
  });

  it('rejects wrong signatures, altered bodies, stale timestamps and missing headers', () => {
    const headers = headersFor(payload);
    assert.throws(() => webhookVerifier.verify(payload, { ...headers, signature: 'v1,AAAA' }), UnauthenticatedError);
    assert.throws(() => webhookVerifier.verify(payload.replace('user_1', 'user_2'), headers), UnauthenticatedError);
    assert.throws(
      () => webhookVerifier.verify(payload, headersFor(payload, new Date(Date.now() - 60 * 60 * 1000))),
      UnauthenticatedError,
    );
    assert.throws(() => webhookVerifier.verify(payload, {}), UnauthenticatedError);
  });
});
