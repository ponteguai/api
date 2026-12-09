import { ApiClient } from '../../lib/api.js';
import { connectGateway, paidOrder, requestRefund } from '../../lib/gateway.js';
import { addMember } from '../../lib/members.js';
import { placeOrderFor } from '../../lib/orders.js';
import { expect, test } from '../fixtures/api.js';

const ITEM = [{ name: 'Fone Premium', priceCents: 10000 }];

interface AuditEntry {
  id: string;
  storeId: string | null;
  occurredAt: string;
  actorType: string;
  actorId: string | null;
  actorLabel: string | null;
  action: string;
  entityType: string;
  entityId: string | null;
  summary: string;
  changes: Record<string, { before?: unknown; after?: unknown; truncated?: boolean } | string[]>;
  requestId: string | null;
  ip: string | null;
  userAgent: string | null;
}

const entries = (api: ApiClient, query = '') => api.get<AuditEntry[]>(`/audit-logs${query}`);
const totalOf = async (api: ApiClient, query = '') => Number((await api.raw('GET', `/audit-logs${query}`)).headers.get('x-total-count'));

/** Minimal RFC 4180 reader: enough for the export (quoted cells, doubled quotes, CRLF rows). */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (quoted) {
      if (char === '"' && text[index + 1] === '"') {
        cell += '"';
        index += 1;
      } else if (char === '"') quoted = false;
      else cell += char;
    } else if (char === '"') quoted = true;
    else if (char === ',') {
      row.push(cell);
      cell = '';
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && text[index + 1] === '\n') index += 1;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else cell += char;
  }
  if (cell !== '' || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

test.describe('audit log: what is recorded', () => {
  test('updates carry only the fields that changed, with before and after, plus who, from where and when',   async ({ provision }) => {
    const shop = await provision({ products: ITEM });
    const me = await shop.api.get<{ user: { id: string } }>('/me', { headers: {} });
    const productId = shop.products[0]!.id;

    await shop.api.patch(`/products/${productId}`, { name: 'Fone Premium Plus', retailPriceCents: 12900 });
    await shop.api.patch(`/stores/${shop.store.id}`, { description: 'Importados com garantia', notifyBuyersOnRefund: false, primaryColor: '#1a2b3c' });

    const [product] = await entries(shop.api, `?action=product.updated&entityId=${productId}`);
    expect(product).toMatchObject({ actorType: 'user', actorId: me.user.id, entityType: 'product', entityId: productId });
    expect(product!.actorLabel).toContain('E2E');
    expect(product!.summary).toContain('Fone Premium Plus');
    expect(product!.changes).toEqual({ name: { before: 'Fone Premium', after: 'Fone Premium Plus' }, retailPriceCents: { before: 10000, after: 12900 } });
    expect(product!.requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(product!.ip).toBeTruthy();
    expect(Date.now() - Date.parse(product!.occurredAt)).toBeLessThan(5 * 60_000);

    const [store] = await entries(shop.api, `?action=store.updated&entityId=${shop.store.id}`);
    expect(store).toMatchObject({ entityType: 'store', storeId: shop.store.id });
    expect(store!.changes).toEqual({
      description: { before: null, after: 'Importados com garantia' },
      notifyBuyersOnRefund: { before: true, after: false },
      primaryColor: { before: null, after: '#1a2b3c' },
    });
  });

  test('creates only have "after"; personal fields are listed by name, never with their values', async ({ provision }) => {
    const shop = await provision();
    await shop.api.patch(`/stores/${shop.store.id}`, { contactEmail: 'segredo@loja.e2e', contactPhone: '+55 45 99999-0000' });

    const [created] = await entries(shop.api, `?action=store.created&entityId=${shop.store.id}`);
    expect(created!.changes).toMatchObject({ name: { after: expect.any(String) }, slug: { after: shop.slug } });
    expect(created!.changes.name).not.toHaveProperty('before');

    const [updated] = await entries(shop.api, `?action=store.updated&entityId=${shop.store.id}`);
    expect(updated!.changes.redactedFields).toEqual(expect.arrayContaining(['contactEmail', 'contactPhone']));
    const raw = JSON.stringify(await entries(shop.api));
    expect(raw).not.toContain('segredo@loja.e2e');
    expect(raw).not.toContain('99999-0000');
  });

  test('refunds leave a trail: requested, then succeeded, with the amount and who asked', async ({ provision, stack }) => {
    const shop = await provision({ products: ITEM });
    const access = await connectGateway(stack, shop);
    const paid = await paidOrder(stack, shop, access);
    const refund = await requestRefund(shop.api, paid.order.id, { amountCents: 5000, reason: 'duplicate' });

    const trail = (await entries(shop.api, `?entityType=refund&entityId=${refund.body.id}`)).reverse();
    expect(trail.map((entry) => entry.action)).toEqual(['order.refund.requested', 'order.refund.succeeded']);
    expect(trail[0]!.changes).toMatchObject({ amountCents: { after: 5000 }, reason: { after: 'duplicate' }, status: { after: 'pending' }, source: { after: 'gateway' } });
    expect(trail[1]!.changes).toMatchObject({ status: { after: 'succeeded' } });
    expect(trail.every((entry) => entry.actorType === 'user' && entry.storeId === shop.store.id)).toBe(true);

    // The payment arrived through the gateway's webhook: that is a webhook actor, not a person
    const [paidEntry] = await entries(shop.api, `?action=order.marked_paid&entityId=${paid.order.id}`);
    expect(paidEntry).toMatchObject({ actorType: 'webhook', actorId: 'pagarme' });
    expect(paidEntry!.changes).toMatchObject({ status: { after: 'paid' } });
  });

  test('a manual status change records before and after', async ({ provision, stack }) => {
    const shop = await provision({ products: ITEM });
    const { order } = await placeOrderFor(stack, shop, { paid: false });
    await shop.api.post(`/orders/${order.id}/mark-paid`);
    const [entry] = await entries(shop.api, `?action=order.marked_paid&entityId=${order.id}`);
    expect(entry!.changes.status).toEqual({ before: 'pending_payment', after: 'paid' });
  });

  test('a rejected change leaves nothing behind', async ({ provision }) => {
    const shop = await provision({ products: ITEM });
    const before = await totalOf(shop.api);
    const rejected = await shop.api.raw('PATCH', `/products/${shop.products[0]!.id}`, { body: { retailPriceCents: -5 } });
    expect(rejected.status).toBe(400);
    expect(await totalOf(shop.api)).toBe(before);
  });
});

test.describe('audit log: reading it', () => {
  test('filters by action prefix, entity, actor type and store, newest first, with the total in X-Total-Count', async ({ provision, stack }) => {
    const shop = await provision({ products: ITEM });
    const access = await connectGateway(stack, shop);
    const paid = await paidOrder(stack, shop, access);
    await requestRefund(shop.api, paid.order.id, { amountCents: 1000 });
    await shop.api.patch(`/products/${shop.products[0]!.id}`, { name: 'Outro nome' });

    const all = await entries(shop.api);
    const times = all.map((entry) => Date.parse(entry.occurredAt));
    expect(times).toEqual([...times].sort((a, b) => b - a));

    // The action filter is a prefix
    expect((await entries(shop.api, '?action=order.')).every((entry) => entry.action.startsWith('order.'))).toBe(true);
    expect(await totalOf(shop.api, '?action=order.refund.')).toBe(2);
    expect(await totalOf(shop.api, '?action=order.refund.requested')).toBe(1);
    expect(await totalOf(shop.api, '?entityType=product&action=product.updated')).toBe(1);
    expect(await totalOf(shop.api, `?entityId=${paid.order.id}`)).toBeGreaterThanOrEqual(1);
    expect(await totalOf(shop.api, '?actorType=webhook')).toBe(1);
    expect(await totalOf(shop.api, `?storeId=${shop.store.id}&action=order.refund.`)).toBe(2);
    expect(await totalOf(shop.api, '?actorType=platform_admin')).toBe(0);

    // Paging keeps the total
    const first = await shop.api.raw('GET', '/audit-logs?limit=2&offset=0');
    const second = await shop.api.raw('GET', '/audit-logs?limit=2&offset=2');
    const [pageOne, pageTwo] = [(await first.json()) as AuditEntry[], (await second.json()) as AuditEntry[]];
    expect(pageOne).toHaveLength(2);
    expect(first.headers.get('x-total-count')).toBe(second.headers.get('x-total-count'));
    expect(pageOne.map((entry) => entry.id)).toEqual(all.slice(0, 2).map((entry) => entry.id));
    expect(pageTwo.map((entry) => entry.id)).toEqual(all.slice(2, 4).map((entry) => entry.id));
    // Out-of-range limits are clamped to what the API serves (1-200), not rejected
    const clamped = await shop.api.raw('GET', '/audit-logs?limit=500');
    expect(clamped.status).toBe(200);
    expect(((await clamped.json()) as unknown[]).length).toBeLessThanOrEqual(200);
    expect(((await (await shop.api.raw('GET', '/audit-logs?limit=0')).json()) as unknown[]).length).toBeGreaterThanOrEqual(1);

    // Date window
    const longAgo = new Date(Date.now() - 24 * 3600_000).toISOString();
    expect(await totalOf(shop.api, `?to=${encodeURIComponent(longAgo)}`)).toBe(0);
    expect(await totalOf(shop.api, `?from=${encodeURIComponent(longAgo)}`)).toBe(all.length);
    expect(await totalOf(shop.api, `?from=${encodeURIComponent(new Date(Date.now() + 3600_000).toISOString())}`)).toBe(0);
    expect((await shop.api.raw('GET', '/audit-logs?from=ontem')).status).toBe(400);
  });

  test('every tenant sees only its own trail', async ({ provision }) => {
    const [a, b] = await Promise.all([provision({ products: ITEM }), provision({ products: ITEM })]);
    await a.api.patch(`/products/${a.products[0]!.id}`, { name: 'Somente da loja A' });
    expect(JSON.stringify(await entries(b.api))).not.toContain('Somente da loja A');
    expect(await totalOf(b.api, `?entityId=${a.products[0]!.id}`)).toBe(0);
    expect(await totalOf(a.api, `?entityId=${a.products[0]!.id}`)).toBeGreaterThan(0);
  });

  test('only owners and admins can read or export it: operators and support get 403, anonymous 401', async ({ provision, stack }) => {
    const shop = await provision({ products: ITEM });
    const operator = await addMember(stack, shop, 'operator');
    const support = await addMember(stack, shop, 'support');
    const admin = await addMember(stack, shop, 'admin');

    for (const client of [operator, support]) {
      expect((await client.raw('GET', '/audit-logs')).status).toBe(403);
      expect((await client.raw('GET', '/audit-logs/export')).status).toBe(403);
    }
    expect((await admin.raw('GET', '/audit-logs')).status).toBe(200);
    expect((await admin.raw('GET', '/audit-logs/export')).status).toBe(200);
    expect((await new ApiClient(stack.urls.api).raw('GET', '/audit-logs', { anonymous: true })).status).toBe(401);
  });
});

test.describe('audit log: CSV export', () => {
  test('is a CSV attachment with one row per entry, and the export itself is audited', async ({ provision }) => {
    const shop = await provision({ products: ITEM });
    await shop.api.patch(`/products/${shop.products[0]!.id}`, { name: 'Linha exportada' });
    const total = await totalOf(shop.api);

    const response = await shop.api.raw('GET', '/audit-logs/export');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toMatch(/^text\/csv/);
    expect(response.headers.get('content-disposition')).toMatch(/^attachment; filename="[^"]+\.csv"$/);
    expect(response.headers.get('x-export-truncated')).toBe('false');
    const rows = parseCsv(await response.text());
    expect(rows[0]).toEqual(['occurredAt', 'actorType', 'actorId', 'actorLabel', 'action', 'entityType', 'entityId', 'storeId', 'summary', 'changes', 'requestId', 'ip', 'userAgent']);
    expect(rows.length - 1).toBe(total);
    const updated = rows.find((row) => row[4] === 'product.updated')!;
    expect(updated[8]).toContain('Linha exportada');
    expect(JSON.parse(updated[9]!)).toEqual({ name: { before: 'Fone Premium', after: 'Linha exportada' } });

    // Exporting is itself an auditable act
    const [exported] = await entries(shop.api, '?action=audit.exported');
    expect(exported).toMatchObject({ actorType: 'user', entityType: 'audit_export' });
  });

  test('cells that start with = + - @ are neutralized so a spreadsheet cannot run them as formulas', async ({ provision, stack }) => {
    const shop = await provision({ products: ITEM });
    const hostile = ['=1+1', '+1+1', '-1+1', '@SUM(1)'];
    for (const firstName of hostile) {
      const member = await addMember(stack, shop, 'admin', { firstName });
      await member.patch(`/stores/${shop.store.id}`, { description: `por ${firstName}` });
    }

    const rows = parseCsv(await (await shop.api.raw('GET', '/audit-logs/export')).text());
    const labels = rows.filter((row) => row[4] === 'store.updated').map((row) => row[3]);
    for (const firstName of hostile) expect(labels.some((label) => label!.startsWith(`'${firstName}`)), firstName).toBe(true);
    // No cell in the whole file starts with a formula character
    const dangerous = rows.slice(1).flatMap((row) => row.filter((cell) => /^[=+\-@]/.test(cell)));
    expect(dangerous).toEqual([]);
  });
});
