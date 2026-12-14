import { ApiClient } from '../../lib/api.js';
import {
  addVerifiedDomain,
  apexHostname,
  customHostname,
  holdElsewhere,
  platformApiFor,
  publishTxt,
  scriptVercel,
  setDnsConfigured,
  vercelDomains,
  vercelRequests,
  type StoreDomain,
} from '../../lib/domains.js';
import { VERCEL } from '../../lib/config.js';
import { expect, test } from '../fixtures/api.js';

// Stores live only at <platform>/<slug> or on a verified custom domain. These rules need a platform domain, which the
// main API of the stack (development: no PLATFORM_DOMAIN, no Vercel settings, so the `development` domain provider) does
// not have, so they run against the second API instance (`urls.apiPlatform`: same database, PLATFORM_DOMAIN, and the
// real Vercel adapter talking to `stack/fake-vercel.ts` through VERCEL_API_URL).

const anonymous = (baseUrl: string) => new ApiClient(baseUrl);
const resolve = (baseUrl: string, query: Record<string, string>) =>
  anonymous(baseUrl).raw('GET', `/public/resolve?${new URLSearchParams(query)}`, { anonymous: true });
const errorOf = async (response: Response) => ((await response.json()) as { error: { code: string; message: string } }).error;

test.describe('public resolution (path mode only under the platform domain)', () => {
  test('<platform>/<slug> and www. resolve in path mode; any other name under the platform domain is not a store', async ({ provision, stack }) => {
    const shop = await provision({ products: [{ name: 'Produto', priceCents: 1000 }] });
    const platform = stack.platform.domain;

    for (const host of [platform, `www.${platform}`]) {
      const response = await resolve(stack.urls.apiPlatform, { host, slug: shop.slug });
      expect(response.status, host).toBe(200);
      expect(await response.json()).toEqual({ slug: shop.slug, name: shop.store.name, mode: 'path', customDomain: null, redirectToSlug: null, externalFrontendUrl: null });
    }

    // Not a store, with or without a slug that does exist: the old `<slug>.<platform>` address and anything below the platform domain
    for (const query of [
      { host: `${shop.slug}.${platform}` },
      { host: `${shop.slug}.${platform}`, slug: shop.slug },
      { host: `loja.${platform}`, slug: shop.slug },
      { host: `a.b.${platform}`, slug: shop.slug },
      { host: platform },
      { host: `www.${platform}` },
    ] as Record<string, string>[]) {
      const response = await resolve(stack.urls.apiPlatform, query);
      expect(response.status, JSON.stringify(query)).toBe(404);
      expect((await errorOf(response)).code).toBe('not_found');
    }
  });

  test('without a platform domain (development) a slug resolves in path mode; the old "subdomain" mode is gone from the contract', async ({ provision, stack }) => {
    const shop = await provision();
    const response = await resolve(stack.urls.api, { slug: shop.slug });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ slug: shop.slug, mode: 'path', customDomain: null });
    expect((await resolve(stack.urls.api, { slug: 'loja-que-nao-existe-e2e' })).status).toBe(404);

    const spec = await (await anonymous(stack.urls.api).raw('GET', '/public/openapi.json', { anonymous: true })).text();
    expect(spec).toContain('custom_domain');
    expect(spec).not.toContain('subdomain');
  });

  test('CORS follows the same rule: the platform origins and the ACTIVE custom domain are allowed, <slug>.<platform> and a pending domain are not', async ({ provision, stack }) => {
    const shop = await provision();
    const platform = stack.platform.domain;
    const custom = await addVerifiedDomain(stack, shop);
    const pending = await platformApiFor(stack, shop).post<StoreDomain>(`/stores/${shop.store.id}/domains`, { hostname: customHostname('pendente') });
    const api = anonymous(stack.urls.apiPlatform);
    const allowedOrigin = async (origin: string) =>
      (await api.raw('GET', `/public/stores/${shop.slug}`, { anonymous: true, headers: { origin } })).headers.get('access-control-allow-origin');

    expect(await allowedOrigin(`https://${platform}`)).toBe(`https://${platform}`);
    expect(await allowedOrigin(`https://www.${platform}`)).toBe(`https://www.${platform}`);
    expect(await allowedOrigin(`https://${custom.hostname}`)).toBe(`https://${custom.hostname}`);
    expect(await allowedOrigin(stack.urls.storefront)).toBe(stack.urls.storefront); // localhost, the development path origin
    expect(await allowedOrigin(`https://${shop.slug}.${platform}`)).toBeNull();
    expect(await allowedOrigin(`https://outra-${custom.hostname}`)).toBeNull();
    expect(await allowedOrigin(`https://${pending.hostname}`), 'pending domain').toBeNull();

    const preflight = await api.raw('OPTIONS', `/public/stores/${shop.slug}/quote`, {
      anonymous: true,
      headers: { origin: `https://${shop.slug}.${platform}`, 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' },
    });
    expect(preflight.headers.get('access-control-allow-origin')).toBeNull();

    const allowedPreflight = await api.raw('OPTIONS', `/public/stores/${shop.slug}/quote`, {
      anonymous: true,
      headers: { origin: `https://${custom.hostname}`, 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' },
    });
    expect(allowedPreflight.headers.get('access-control-allow-origin')).toBe(`https://${custom.hostname}`);
  });
});

test.describe('custom domains (Vercel)', () => {
  test('the platform domain, www. and any name under it cannot be added as a custom domain', async ({ provision, stack }) => {
    const shop = await provision();
    const platform = stack.platform.domain;
    const api = platformApiFor(stack, shop);

    for (const hostname of [platform, `www.${platform}`, `${shop.slug}.${platform}`, `a.b.${platform}`, platform.toUpperCase(), `${platform}.`]) {
      const response = await api.raw('POST', `/stores/${shop.store.id}/domains`, { body: { hostname } });
      const error = await errorOf(response);
      expect(response.status, hostname).toBe(400);
      expect(error.code, hostname).toBe('validation_error');
      expect(error.message, hostname).toContain(`${platform} and its subdomains cannot be used as a custom domain`);
      expect(await vercelRequests(stack, hostname.replace(/\.$/, '').toLowerCase()), `${hostname} never reaches Vercel`).toEqual([]);
    }
    expect(await api.get<StoreDomain[]>(`/stores/${shop.store.id}/domains`)).toEqual([]);

    // Names that merely end like the platform domain are somebody else's domain and stay possible
    const lookalike = `x${platform}`;
    const accepted = await api.post<StoreDomain>(`/stores/${shop.store.id}/domains`, { hostname: lookalike });
    expect(accepted.hostname).toBe(lookalike);
  });

  test('add a subdomain: pending with a CNAME instruction, still pending (with a reason) while DNS is not set, active once it is; only an active domain resolves a store', async ({ provision, stack }) => {
    const shop = await provision();
    const api = platformApiFor(stack, shop);
    const hostname = customHostname();

    const added = await api.post<StoreDomain>(`/stores/${shop.store.id}/domains`, { hostname });
    expect(added).toMatchObject({ hostname, storeId: shop.store.id, tenantId: shop.tenantId, status: 'pending', provider: 'vercel', providerId: hostname, verifiedAt: null });
    expect(added.dnsInstructions).toEqual([{ type: 'CNAME', host: hostname, value: 'cname.vercel-dns.com', purpose: expect.any(String) }]);
    expect(added.statusReason).toContain('does not point to the store yet');
    expect(added).not.toHaveProperty('dnsRecords');
    expect(added).not.toHaveProperty('lastError');

    // The API really called Vercel's project-domains endpoint, with the platform's token
    const sent = await vercelRequests(stack, hostname, 'POST');
    expect(sent[0]).toMatchObject({ path: `/v10/projects/${VERCEL.projectId}/domains`, authorization: `Bearer ${VERCEL.token}`, body: { name: hostname } });

    // Not a store while pending, on either API instance
    expect((await resolve(stack.urls.apiPlatform, { host: hostname })).status).toBe(404);
    expect((await resolve(stack.urls.api, { host: hostname })).status).toBe(404);

    const stillPending = await api.post<StoreDomain>(`/stores/${shop.store.id}/domains/${added.id}/verify`);
    expect(stillPending).toMatchObject({ id: added.id, status: 'pending', verifiedAt: null });
    expect(stillPending.statusReason).toContain('does not point to the store yet');
    expect((await resolve(stack.urls.apiPlatform, { host: hostname })).status).toBe(404);

    await setDnsConfigured(stack, hostname);
    const verified = await api.post<StoreDomain>(`/stores/${shop.store.id}/domains/${added.id}/verify`);
    expect(verified).toMatchObject({ hostname, status: 'active', statusReason: null });
    expect(verified.verifiedAt).not.toBeNull();
    expect(verified.dnsInstructions).toEqual([{ type: 'CNAME', host: hostname, value: 'cname.vercel-dns.com', purpose: expect.any(String) }]);

    const resolved = await resolve(stack.urls.apiPlatform, { host: hostname });
    expect(resolved.status).toBe(200);
    expect(await resolved.json()).toEqual({ slug: shop.slug, name: shop.store.name, mode: 'custom_domain', customDomain: hostname, redirectToSlug: null, externalFrontendUrl: null });
    // The slug does not matter for a custom domain: the host decides
    expect(await (await resolve(stack.urls.apiPlatform, { host: hostname, slug: 'outra-loja' })).json()).toMatchObject({ slug: shop.slug, mode: 'custom_domain' });
    // The main API (no platform domain) classifies the same host the same way: that is what the storefront asks
    expect(await (await resolve(stack.urls.api, { host: hostname })).json()).toMatchObject({ slug: shop.slug, mode: 'custom_domain' });
    // The public store lists it as its canonical address
    expect(await (await resolve(stack.urls.api, { slug: shop.slug })).json()).toMatchObject({ mode: 'path', customDomain: hostname });

    const listed = await api.get<StoreDomain[]>(`/stores/${shop.store.id}/domains`);
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ id: added.id, status: 'active', statusReason: null });
  });

  test('an active domain whose DNS stops pointing at Vercel goes back to pending and stops resolving', async ({ provision, stack }) => {
    const shop = await provision();
    const api = platformApiFor(stack, shop);
    const domain = await addVerifiedDomain(stack, shop);
    expect((await resolve(stack.urls.apiPlatform, { host: domain.hostname })).status).toBe(200);

    await setDnsConfigured(stack, domain.hostname, false);
    const checked = await api.post<StoreDomain>(`/stores/${shop.store.id}/domains/${domain.id}/verify`);
    expect(checked).toMatchObject({ status: 'pending', verifiedAt: null });
    expect(checked.statusReason).toContain('does not point to the store yet');
    expect((await resolve(stack.urls.apiPlatform, { host: domain.hostname })).status).toBe(404);
  });

  test('an apex domain gets an A record', async ({ provision, stack }) => {
    const shop = await provision();
    const api = platformApiFor(stack, shop);
    const hostname = apexHostname();

    const added = await api.post<StoreDomain>(`/stores/${shop.store.id}/domains`, { hostname });
    expect(added.status).toBe('pending');
    expect(added.dnsInstructions).toEqual([{ type: 'A', host: hostname, value: '76.76.21.21', purpose: expect.any(String) }]);

    await setDnsConfigured(stack, hostname);
    const verified = await api.post<StoreDomain>(`/stores/${shop.store.id}/domains/${added.id}/verify`);
    expect(verified).toMatchObject({ status: 'active', statusReason: null });
    expect((await resolve(stack.urls.apiPlatform, { host: hostname })).status).toBe(200);
  });

  test('a hostname held on another Vercel account needs the TXT challenge first: pending with a reason until the TXT is published, then DNS', async ({ provision, stack }) => {
    const shop = await provision();
    const api = platformApiFor(stack, shop);
    const hostname = customHostname('emuso');
    const apex = hostname.split('.').slice(-3).join('.');
    await holdElsewhere(stack, hostname);

    const added = await api.post<StoreDomain>(`/stores/${shop.store.id}/domains`, { hostname });
    expect(added.status).toBe('pending');
    // The ownership challenge comes first, then the routing record
    expect(added.dnsInstructions.map((record) => record.type)).toEqual(['TXT', 'CNAME']);
    expect(added.dnsInstructions[0]).toMatchObject({ type: 'TXT', host: `_vercel.${apex}`, value: expect.stringContaining('vc-domain-verify=') });
    expect(added.statusReason).toContain('TXT');

    const unproven = await api.post<StoreDomain>(`/stores/${shop.store.id}/domains/${added.id}/verify`);
    expect(unproven.status).toBe('pending');
    expect(unproven.statusReason).toContain('TXT record was not found yet');
    expect(unproven.dnsInstructions.map((record) => record.type)).toEqual(['TXT', 'CNAME']);

    await publishTxt(stack, hostname);
    const proven = await api.post<StoreDomain>(`/stores/${shop.store.id}/domains/${added.id}/verify`);
    expect(proven.status).toBe('pending');
    expect(proven.statusReason).toContain('does not point to the store yet');
    expect(proven.dnsInstructions.map((record) => record.type)).toEqual(['CNAME']);

    await setDnsConfigured(stack, hostname);
    expect((await api.post<StoreDomain>(`/stores/${shop.store.id}/domains/${added.id}/verify`)).status).toBe('active');
    expect((await resolve(stack.urls.apiPlatform, { host: hostname })).status).toBe(200);
  });

  test('without Vercel settings (the main API) the development provider registers nothing and verify activates the domain', async ({ provision, stack }) => {
    const shop = await provision();
    const hostname = customHostname('dev');

    const added = await shop.api.post<StoreDomain>(`/stores/${shop.store.id}/domains`, { hostname });
    expect(added).toMatchObject({ hostname, status: 'pending', provider: 'development' });
    expect(added.dnsInstructions).toEqual([{ type: 'CNAME', host: hostname, value: 'development.invalid', purpose: expect.any(String) }]);
    expect((await resolve(stack.urls.api, { host: hostname })).status).toBe(404);

    const verified = await shop.api.post<StoreDomain>(`/stores/${shop.store.id}/domains/${added.id}/verify`);
    expect(verified).toMatchObject({ status: 'active', statusReason: null });
    expect(await (await resolve(stack.urls.api, { host: hostname })).json()).toMatchObject({ slug: shop.slug, mode: 'custom_domain' });

    expect(await vercelRequests(stack, hostname)).toEqual([]);
    expect(await vercelDomains(stack)).not.toContain(hostname);
  });

  test('a hostname can be added once: the same store and another tenant both get 409, and Vercel is asked only once', async ({ provision, stack }) => {
    const shop = await provision();
    const outsider = await provision();
    const api = platformApiFor(stack, shop);
    const hostname = customHostname();
    await api.post(`/stores/${shop.store.id}/domains`, { hostname });

    const again = await api.raw('POST', `/stores/${shop.store.id}/domains`, { body: { hostname } });
    expect(again.status).toBe(409);
    expect((await errorOf(again)).code).toBe('conflict');

    const other = await platformApiFor(stack, outsider).raw('POST', `/stores/${outsider.store.id}/domains`, { body: { hostname: hostname.toUpperCase() } });
    expect(other.status).toBe(409);
    expect((await errorOf(other)).code).toBe('conflict');

    expect(await vercelRequests(stack, hostname, 'POST'), 'the duplicate is refused before Vercel is called').toHaveLength(1);
    expect(await platformApiFor(stack, outsider).get<StoreDomain[]>(`/stores/${outsider.store.id}/domains`)).toEqual([]);
  });

  test('tenants cannot see, verify or remove each other\'s domains', async ({ provision, stack }) => {
    const owner = await provision();
    const intruder = await provision();
    const domain = await addVerifiedDomain(stack, owner);
    const spy = platformApiFor(stack, intruder);

    // Through the owner's store id (a store the intruder cannot see) and through the intruder's own store with the owner's domain id
    expect(await spy.get<StoreDomain[]>(`/stores/${owner.store.id}/domains`)).toEqual([]);
    for (const storeId of [owner.store.id, intruder.store.id]) {
      expect((await spy.raw('POST', `/stores/${storeId}/domains/${domain.id}/verify`)).status, `verify via ${storeId}`).toBe(404);
      expect((await spy.raw('DELETE', `/stores/${storeId}/domains/${domain.id}`)).status, `delete via ${storeId}`).toBe(404);
    }
    expect((await spy.raw('POST', `/stores/${owner.store.id}/domains`, { body: { hostname: customHostname() } })).status, 'add to a foreign store').toBeGreaterThanOrEqual(400);

    // Nothing happened to the owner's domain, here or at Vercel
    expect(await platformApiFor(stack, owner).get<StoreDomain[]>(`/stores/${owner.store.id}/domains`)).toMatchObject([{ id: domain.id, status: 'active' }]);
    expect(await vercelDomains(stack)).toContain(domain.hostname);
    expect(await vercelRequests(stack, domain.hostname, 'DELETE')).toEqual([]);
    expect(await (await resolve(stack.urls.apiPlatform, { host: domain.hostname })).json()).toMatchObject({ slug: owner.slug });
  });

  test('removal detaches the hostname from Vercel first; a failing Vercel keeps the row and the call can be repeated', async ({ provision, stack }) => {
    const shop = await provision();
    const api = platformApiFor(stack, shop);
    const domain = await addVerifiedDomain(stack, shop);
    expect(await vercelDomains(stack)).toContain(domain.hostname);

    // Vercel is down for the first attempt
    await scriptVercel(stack, 'DELETE', domain.hostname, [{ status: 500, body: { error: { code: 'internal_server_error' } } }]);
    const failed = await api.raw('DELETE', `/stores/${shop.store.id}/domains/${domain.id}`);
    expect(failed.status).toBe(502);
    expect((await errorOf(failed)).code).toBe('gateway_error');
    expect(await api.get<StoreDomain[]>(`/stores/${shop.store.id}/domains`), 'the row stays').toMatchObject([{ id: domain.id, status: 'active' }]);
    expect(await vercelDomains(stack), 'and so does the hostname at Vercel').toContain(domain.hostname);
    expect((await resolve(stack.urls.apiPlatform, { host: domain.hostname })).status).toBe(200);

    const removed = await api.raw('DELETE', `/stores/${shop.store.id}/domains/${domain.id}`);
    expect(removed.status).toBeLessThan(300);
    const deletes = await vercelRequests(stack, domain.hostname, 'DELETE');
    expect(deletes.map((entry) => entry.path)).toEqual(Array(2).fill(`/v9/projects/${VERCEL.projectId}/domains/${encodeURIComponent(domain.hostname)}`));
    expect(await vercelDomains(stack)).not.toContain(domain.hostname);
    expect(await api.get<StoreDomain[]>(`/stores/${shop.store.id}/domains`)).toEqual([]);
    expect((await resolve(stack.urls.apiPlatform, { host: domain.hostname })).status).toBe(404);
  });

  test('Vercel rate limits surface as a retriable 429 with Retry-After, and nothing is left behind', async ({ provision, stack }) => {
    const shop = await provision();
    const api = platformApiFor(stack, shop);
    const hostname = customHostname();

    await scriptVercel(stack, 'POST', hostname, [{ status: 429, headers: { 'retry-after': '42' }, body: { error: { code: 'too_many_requests' } } }]);
    const limited = await api.raw('POST', `/stores/${shop.store.id}/domains`, { body: { hostname } });
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBe('42');
    expect((await errorOf(limited)).code).toBe('rate_limited');
    expect(await api.get<StoreDomain[]>(`/stores/${shop.store.id}/domains`), 'no half-added row').toEqual([]);

    // The same request works once Vercel stops limiting
    const added = await api.post<StoreDomain>(`/stores/${shop.store.id}/domains`, { hostname });
    expect(added).toMatchObject({ hostname, status: 'pending' });

    // And on verify (the configuration lookup is the call that is limited this time)
    await scriptVercel(stack, 'GET', hostname, [{ status: 429, headers: { 'retry-after': '30' } }], '/config');
    const verifyLimited = await api.raw('POST', `/stores/${shop.store.id}/domains/${added.id}/verify`);
    expect(verifyLimited.status).toBe(429);
    expect(verifyLimited.headers.get('retry-after')).toBe('30');
    expect((await api.post<StoreDomain>(`/stores/${shop.store.id}/domains/${added.id}/verify`)).status).toBe('pending');
  });

  test('the removed Caddy "ask" endpoint is gone on both API instances', async ({ provision, stack }) => {
    const shop = await provision();
    const domain = await addVerifiedDomain(stack, shop);
    for (const [baseUrl, headers] of [
      [stack.urls.apiPlatform, {}],
      [stack.urls.api, {}],
      [stack.urls.apiPlatform, { 'x-internal-token': 'a'.repeat(32) }],
    ] as [string, Record<string, string>][]) {
      const response = await anonymous(baseUrl).raw('GET', `/internal/domains/allowed?${new URLSearchParams({ domain: domain.hostname })}`, { anonymous: true, headers });
      expect(response.status, `${baseUrl} ${JSON.stringify(headers)}`).toBe(404);
    }
  });
});
