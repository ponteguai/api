import { ApiClient } from '../../lib/api.js';
import { placeOrder } from '../../lib/platform.js';
import { expect, test } from '../fixtures/api.js';

const total = (response: Response) => response.headers.get('x-total-count');

test.describe('X-Total-Count', () => {
  test('the public catalog answers a plain array plus the total of matches, ignoring limit and offset', async ({ stack }) => {
    const anonymous = new ApiClient(stack.urls.api);
    const slug = stack.demo.slug;

    const page = await anonymous.raw('GET', `/public/stores/${slug}/products?limit=5&offset=0`, { anonymous: true });
    expect(page.status).toBe(200);
    expect(Array.isArray(await page.json())).toBe(true);
    expect(total(page)).toBe(String(stack.demo.productNames.length));

    const searched = await anonymous.raw('GET', `/public/stores/${slug}/products?q=Aurora`, { anonymous: true });
    expect(total(searched)).toBe('1');

    const beyond = await anonymous.raw('GET', `/public/stores/${slug}/products?limit=24&offset=999`, { anonymous: true });
    expect(await beyond.json()).toEqual([]);
    expect(total(beyond)).toBe(String(stack.demo.productNames.length));

    const none = await anonymous.raw('GET', `/public/stores/${slug}/products?q=nada-parecido-xyz`, { anonymous: true });
    expect(total(none)).toBe('0');
  });

  test('browsers on the store origin may read the header (CORS expose)', async ({ stack }) => {
    const response = await fetch(`${stack.urls.api}/v1/public/stores/${stack.demo.slug}/products?limit=1`, { headers: { origin: stack.urls.storefront, 'x-forwarded-for': '10.77.0.1' } });
    expect(response.headers.get('access-control-allow-origin')).toBe(stack.urls.storefront);
    expect(response.headers.get('access-control-expose-headers')?.toLowerCase()).toContain('x-total-count');
  });

  test('staff lists (products, orders, customers) carry the total of the tenant, filters included', async ({ provision, stack }) => {
    const shop = await provision({ products: Array.from({ length: 7 }, (_, i) => ({ name: i < 3 ? `Camiseta ${i}` : `Caneca ${i}`, priceCents: 1000 })) });

    const all = await shop.api.raw('GET', '/products?limit=2&offset=0');
    expect((await all.json()) as unknown[]).toHaveLength(2);
    expect(total(all)).toBe('7');
    expect(total(await shop.api.raw('GET', '/products?q=Camiseta&limit=1'))).toBe('3');
    expect(total(await shop.api.raw('GET', '/products?active=false'))).toBe('0');

    await Promise.all([0, 1, 2].map(() => placeOrder(stack, shop.slug, [{ productId: shop.products[0]!.id, quantity: 1 }])));
    const orders = await shop.api.raw('GET', '/orders?limit=1');
    expect(total(orders)).toBe('3');
    expect(total(await shop.api.raw('GET', '/orders?status=paid'))).toBe('0');
    expect(total(await shop.api.raw('GET', '/customers?limit=1'))).toBe('3');
  });

  test('the total never crosses tenants', async ({ provision }) => {
    const [a, b] = await Promise.all([provision({ products: [{ name: 'A1', priceCents: 100 }] }), provision({ products: [{ name: 'B1', priceCents: 100 }, { name: 'B2', priceCents: 100 }] })]);
    expect(total(await a.api.raw('GET', '/products'))).toBe('1');
    expect(total(await b.api.raw('GET', '/products'))).toBe('2');
  });
});

test.describe('OpenAPI of the dashboard API', () => {
  test('GET /v1/openapi.json describes the authenticated API', async ({ stack }) => {
    const response = await new ApiClient(stack.urls.api).raw('GET', '/openapi.json', { anonymous: true });
    expect(response.status).toBe(200);
    const document = (await response.json()) as { openapi: string; paths: Record<string, Record<string, unknown>>; components?: { securitySchemes?: Record<string, unknown> } };

    expect(document.openapi).toMatch(/^3\.1/);
    expect(Object.keys(document.components?.securitySchemes ?? {}).length).toBeGreaterThan(0);
    const paths = Object.keys(document.paths);
    expect(paths.some((path) => /\/stores\/\{storeId\}\/uploads$/.test(path))).toBe(true);
    expect(paths.some((path) => /\/products$/.test(path))).toBe(true);
    expect(paths.some((path) => /\/orders\/\{orderId\}\/shipments\/\{shipmentId\}$/.test(path))).toBe(true);
    // The pagination header is part of the contract
    expect(JSON.stringify(document)).toContain('X-Total-Count');
  });

  test('the public contract is still served and lists the same public paths the storefront uses', async ({ stack }) => {
    const response = await new ApiClient(stack.urls.api).raw('GET', '/public/openapi.json', { anonymous: true });
    expect(response.status).toBe(200);
    const document = (await response.json()) as { paths: Record<string, unknown> };
    const paths = Object.keys(document.paths);
    for (const expected of [/\/public\/stores\/\{slug\}$/, /\/public\/stores\/\{slug\}\/products$/, /\/public\/stores\/\{slug\}\/checkout$/, /\/public\/orders\/\{token\}$/]) {
      expect(paths.some((path) => expected.test(path)), String(expected)).toBe(true);
    }
  });
});
