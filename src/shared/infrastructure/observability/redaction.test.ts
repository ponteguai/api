import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { redactDeep, redactHeaders, REDACTED, scrubString } from './redaction';

const TENANT = '3f2c1d0e-8a7b-4c6d-9e5f-0a1b2c3d4e5f';

describe('scrubString', () => {
  it('masks bearer tokens, JWTs and provider keys', () => {
    const jwt = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1c2VyXzEyMyJ9.c2lnbmF0dXJlLWJ5dGVz';
    const text = scrubString(`auth failed: Authorization: Bearer ${jwt}; key sk_live_abcdef1234567890 and whsec_abcdef1234567890; openai sk-abcdefghijklmnop1234`);
    assert.ok(!text.includes('eyJ'));
    assert.ok(!text.includes('sk_live_'));
    assert.ok(!text.includes('whsec_abcdef'));
    assert.ok(!text.includes('sk-abcdefghijklmnop'));
    assert.match(text, /auth failed/);
  });

  it('masks order access tokens, preview tokens and credentials in URLs, but keeps ids that are not secrets', () => {
    const orderToken = 'Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MGFiY2RlZmdoaWo'; // 43 chars of base64url
    const preview = 'eyJzdG9yZUlkIjoiYWJjIiwiZXhwIjoxfQ.c2lnbmF0dXJlMTIzNDU2Nzg5MA';
    const text = scrubString(
      `GET /public/orders/${orderToken}?token=abc123 theme-preview ${preview} tenant ${TENANT} redis://user:hunter2@cache.internal:6379/0 https://x.test/cb?secret=shh&page=2`,
    );
    assert.ok(!text.includes(orderToken));
    assert.ok(!text.includes(preview));
    assert.ok(!text.includes('hunter2'));
    assert.ok(!text.includes('shh'));
    assert.ok(text.includes(TENANT), 'UUIDs are ids, not secrets');
    assert.match(text, /page=2/);
    assert.match(text, /cache\.internal/);
  });

  it('masks base64 images and bounds huge strings', () => {
    const image = `data:image/png;base64,${'A'.repeat(5_000)}`;
    const text = scrubString(`uploaded ${image}`);
    assert.ok(!text.includes('AAAA'));
    assert.ok(text.length < 200);
    assert.ok(scrubString('word '.repeat(5_000)).length < 2_100);
  });

  it('leaves ordinary text alone', () => {
    assert.equal(scrubString('Order 42 paid in 130ms for store loja-do-joao'), 'Order 42 paid in 130ms for store loja-do-joao');
  });
});

describe('redactDeep', () => {
  it('masks sensitive keys at any depth, case-insensitively', () => {
    const out = redactDeep({
      user: 'maria',
      headers: { Authorization: 'Bearer abc', 'x-request-id': 'req-1', Cookie: 'sid=1', 'Stripe-Signature': 't=1,v1=abc' },
      nested: { list: [{ password: 'p', apiKey: 'k', secretKey: 's', refresh_token: 't', ok: 1 }] },
      webhookSecretHash: 'h',
      tokenCiphertext: 'v1.k.x.y',
    }) as Record<string, any>;
    assert.equal(out.user, 'maria');
    assert.equal(out.headers.Authorization, REDACTED);
    assert.equal(out.headers.Cookie, REDACTED);
    assert.equal(out.headers['Stripe-Signature'], REDACTED);
    assert.equal(out.headers['x-request-id'], 'req-1');
    assert.deepEqual(out.nested.list[0], { password: REDACTED, apiKey: REDACTED, secretKey: REDACTED, refresh_token: REDACTED, ok: 1 });
    assert.equal(out.webhookSecretHash, REDACTED);
    assert.equal(out.tokenCiphertext, REDACTED);
  });

  it('scrubs values of harmless keys too, and reduces errors to name, message and stack', () => {
    const error = new Error('request to https://api.x.test/v1?token=abc failed for Bearer abcdefghijkl');
    const out = redactDeep({ message: 'sent sk_test_1234567890abcdef', error }) as Record<string, any>;
    assert.ok(!out.message.includes('sk_test_'));
    assert.equal(out.error.name, 'Error');
    assert.ok(!out.error.message.includes('abcdefghijkl') && !out.error.message.includes('token=abc'));
    assert.ok(!out.error.stack.includes('abcdefghijkl'));
  });

  it('summarizes binaries, survives cycles and bounds depth', () => {
    const cyclic: Record<string, unknown> = { name: 'a' };
    cyclic.self = cyclic;
    const deep = { a: { b: { c: { d: { e: { f: { g: { h: 1 } } } } } } } };
    const out = redactDeep({ image: Buffer.alloc(10_000), cyclic, deep }) as Record<string, any>;
    assert.equal(out.image, '[binary 10000 bytes]');
    assert.equal(out.cyclic.self, '[circular]');
    assert.ok(JSON.stringify(out.deep).includes('[truncated]'));
  });
});

describe('redactHeaders', () => {
  it('never lets credentials through, whatever their value looks like', () => {
    const out = redactHeaders({ authorization: 'x', cookie: 'y', 'x-api-key': 'z', 'proxy-authorization': 'q', 'user-agent': 'curl/8', 'x-tenant-id': TENANT });
    assert.deepEqual(out, { authorization: REDACTED, cookie: REDACTED, 'x-api-key': REDACTED, 'proxy-authorization': REDACTED, 'user-agent': 'curl/8', 'x-tenant-id': TENANT });
  });
});
