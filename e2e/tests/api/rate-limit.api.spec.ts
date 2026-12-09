import { randomBytes } from 'node:crypto';
import { ApiClient, randomClientIp } from '../../lib/api.js';
import { expect, test } from '../fixtures/api.js';

// The API counts public reads per client IP (120/min) and honours the storefront's trusted headers on /v1/public/*:
//   X-Frontend-Token alone         -> one shared, generous bucket (FRONTEND_RATE_LIMIT_PER_MINUTE, 6000 by default)
//   X-Frontend-Token + X-Client-Ip -> that visitor's own 120/min bucket
//   no token / a wrong token       -> the real (proxy) address; X-Client-Ip is never trusted
// The stack's edge proxy gives every request its own address, which would hide all of this, so these specs talk to the API
// directly with a FIXED source: the API trusts one proxy hop (TRUST_PROXY_HOPS=1), i.e. the last X-Forwarded-For entry.
// Each test uses its own source address and its own store, and the file runs serially: the token-only bucket is shared by
// every server-side call of the storefront suite (far below 6000/min), so a burst of ~150 here is harmless to the others.
test.describe.configure({ mode: 'serial' });

const LIMIT = 120;
const BURST = 150;

interface Hit {
  status: number;
  retryAfter: string | null;
}

test.describe('public rate limits and the trusted frontend', () => {
  const anonymous = (baseUrl: string) => new ApiClient(baseUrl);

  async function burst(baseUrl: string, path: string, count: number, headers: (index: number) => Record<string, string>): Promise<Hit[]> {
    const hits: Hit[] = [];
    for (let start = 0; start < count; start += 25) {
      const batch = await Promise.all(
        Array.from({ length: Math.min(25, count - start) }, async (_unused, offset) => {
          const response = await anonymous(baseUrl).raw('GET', path, { anonymous: true, headers: headers(start + offset) });
          await response.arrayBuffer();
          return { status: response.status, retryAfter: response.headers.get('retry-after') };
        }),
      );
      hits.push(...batch);
    }
    return hits;
  }

  const count = (hits: Hit[], status: number) => hits.filter((hit) => hit.status === status).length;

  test('token-only requests share the generous bucket: no 429 after 150 requests in a minute, and the source address is not counted', async ({ provision, stack }) => {
    const shop = await provision({ products: [{ name: 'Produto', priceCents: 1000 }] });
    const path = `/public/stores/${shop.slug}/products`;
    const source = randomClientIp();

    const hits = await burst(stack.urls.api, path, BURST, () => ({ 'x-forwarded-for': source, 'x-frontend-token': stack.frontendTrustToken }));
    expect(count(hits, 200)).toBe(BURST);

    // The same source without the token still has its whole per-IP allowance
    const direct = await anonymous(stack.urls.api).raw('GET', path, { anonymous: true, headers: { 'x-forwarded-for': source } });
    expect(direct.status).toBe(200);
  });

  test('a token with a malformed X-Client-Ip is token-only (shared bucket, never the per-IP one)', async ({ provision, stack }) => {
    const shop = await provision();
    const path = `/public/stores/${shop.slug}/products`;
    const source = randomClientIp();

    for (const clientIp of ['not-an-ip', '203.0.113.7, 198.51.100.9', '203.0.113.7:8080']) {
      const hits = await burst(stack.urls.api, path, LIMIT + 10, () => ({ 'x-forwarded-for': source, 'x-frontend-token': stack.frontendTrustToken, 'x-client-ip': clientIp }));
      expect(count(hits, 200), clientIp).toBe(LIMIT + 10);
    }
  });

  test('without the token the same traffic hits the per-IP limit: 120 answers, then 429 with Retry-After', async ({ provision, stack }) => {
    const shop = await provision();
    const path = `/public/stores/${shop.slug}/products`;
    const source = randomClientIp();

    const hits = await burst(stack.urls.api, path, BURST, () => ({ 'x-forwarded-for': source }));
    expect(count(hits, 200)).toBe(LIMIT);
    expect(count(hits, 429)).toBe(BURST - LIMIT);
    const retryAfter = Number(hits.find((hit) => hit.status === 429)!.retryAfter);
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(60);

    // A different address is unaffected
    const other = await anonymous(stack.urls.api).raw('GET', path, { anonymous: true, headers: { 'x-forwarded-for': randomClientIp() } });
    expect(other.status).toBe(200);
  });

  test('a wrong (or empty) token behaves like no token, and X-Client-Ip is not trusted without the token', async ({ provision, stack }) => {
    const shop = await provision();
    const path = `/public/stores/${shop.slug}/products`;
    const wrong = `${stack.frontendTrustToken.slice(0, -1)}${stack.frontendTrustToken.endsWith('x') ? 'y' : 'x'}`;

    for (const token of [wrong, 'short', randomBytes(30).toString('hex'), '']) {
      const source = randomClientIp();
      // Every request names a different "visitor": if X-Client-Ip were honoured, none of them would reach the limit
      const hits = await burst(stack.urls.api, path, BURST, (index) => ({ 'x-forwarded-for': source, 'x-frontend-token': token, 'x-client-ip': `203.0.113.${(index % 250) + 1}` }));
      expect(count(hits, 200), `token "${token.slice(0, 6)}"`).toBe(LIMIT);
      expect(count(hits, 429), `token "${token.slice(0, 6)}"`).toBe(BURST - LIMIT);
    }

    // X-Client-Ip alone: same
    const source = randomClientIp();
    const alone = await burst(stack.urls.api, path, BURST, (index) => ({ 'x-forwarded-for': source, 'x-client-ip': `203.0.113.${(index % 250) + 1}` }));
    expect(count(alone, 429)).toBe(BURST - LIMIT);
  });

  test('token + X-Client-Ip counts per visitor: two addresses behind the same source do not share the 120/min budget', async ({ provision, stack }) => {
    const shop = await provision();
    const path = `/public/stores/${shop.slug}/products`;
    const source = randomClientIp();
    const trusted = (clientIp: string) => ({ 'x-forwarded-for': source, 'x-frontend-token': stack.frontendTrustToken, 'x-client-ip': clientIp });
    const first = '203.0.113.10';
    const second = '203.0.113.11';

    const drained = await burst(stack.urls.api, path, BURST, () => trusted(first));
    expect(count(drained, 200)).toBe(LIMIT);
    expect(count(drained, 429)).toBe(BURST - LIMIT);

    // Another visitor through the same frontend (same source address and token) has a full allowance
    const fresh = await burst(stack.urls.api, path, LIMIT, () => trusted(second));
    expect(count(fresh, 200)).toBe(LIMIT);
    expect(count(await burst(stack.urls.api, path, 1, () => trusted(second)), 429)).toBe(1);

    // The first visitor is still limited, and the counter is the visitor's, not the source's or the shared bucket's
    expect((await burst(stack.urls.api, path, 1, () => trusted(first)))[0]!.status).toBe(429);
    expect((await burst(stack.urls.api, path, 1, () => ({ 'x-forwarded-for': source })))[0]!.status, 'the source address itself').toBe(200);
    expect((await burst(stack.urls.api, path, 1, () => ({ 'x-forwarded-for': source, 'x-frontend-token': stack.frontendTrustToken })))[0]!.status, 'token-only').toBe(200);
  });

  test('IPv6 spellings of one visitor share a counter', async ({ provision, stack }) => {
    const shop = await provision();
    const path = `/public/stores/${shop.slug}/products`;
    const source = randomClientIp();
    const trusted = (clientIp: string) => ({ 'x-forwarded-for': source, 'x-frontend-token': stack.frontendTrustToken, 'x-client-ip': clientIp });

    expect(count(await burst(stack.urls.api, path, LIMIT, () => trusted('2001:db8::1')), 200)).toBe(LIMIT);
    expect((await burst(stack.urls.api, path, 1, () => trusted('2001:0db8:0:0:0:0:0:1')))[0]!.status).toBe(429);
    expect((await burst(stack.urls.api, path, 1, () => trusted('2001:db8::2')))[0]!.status).toBe(200);
  });

  test('checkout never uses the generous bucket: with only the token it still stops at 10 per minute', async ({ provision, stack }) => {
    const shop = await provision();
    const source = randomClientIp();
    const post = async () => {
      const response = await anonymous(stack.urls.api).raw('POST', `/public/stores/${shop.slug}/checkout`, {
        anonymous: true,
        body: {},
        headers: { 'x-forwarded-for': source, 'x-frontend-token': stack.frontendTrustToken },
      });
      await response.arrayBuffer();
      return response.status;
    };

    // An empty body is refused as invalid (400) once the limiter let it through
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 12; attempt += 1) statuses.push(await post());
    expect(statuses.slice(0, 10)).toEqual(Array(10).fill(400));
    expect(statuses.slice(10)).toEqual([429, 429]);
  });
});
