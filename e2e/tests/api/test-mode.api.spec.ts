import { ADMIN_CLERK_USER_ID } from '../../lib/config.js';
import { connectGateway, paidOrder, refundCallsFor, requestRefund } from '../../lib/gateway.js';
import { inboxFor } from '../../lib/inbox.js';
import { enablePayments, getOrder, listOrders, pagarmeKey, placeOrder, provisionStore, uniqueSuffix, userFor, type OrderResult, type ProvisionedStore } from '../../lib/platform.js';
import type { StackState } from '../../lib/state.js';
import { createStaffOrder, credentialStatus, dashboardSummary, publicOrder, publicStore, TEST_EMAIL_NOTICE } from '../../lib/testmode.js';
import { expect, test } from '../fixtures/api.js';

// A store whose Pagar.me key starts with `sk_test_` is in test mode. The stack's default key is `sk_live_`-shaped, so every other
// spec runs on live stores; here `provision({ paymentsMode: 'test' })` is the opt-in.

const ITEM = [{ name: 'Fone Premium', priceCents: 10000 }];

const orderOf = async (shop: ProvisionedStore, placed: OrderResult) => (await listOrders(shop.api)).find((order) => order.id.slice(0, 8).toUpperCase() === placed.reference)!;

const buy = (stack: StackState, shop: ProvisionedStore, email = `comprador-${uniqueSuffix()}@e2e.test`) => placeOrder(stack, shop.slug, [{ productId: shop.products[0]!.id, quantity: 1 }], { email });

/** Orders of the tenant with the `test` filter: ids and the X-Total-Count header. */
async function filtered(shop: ProvisionedStore, test: string) {
  const response = await shop.api.raw('GET', `/orders?test=${test}`);
  return { status: response.status, total: Number(response.headers.get('x-total-count')), ids: ((await response.json()) as { id: string }[]).map((order) => order.id) };
}

const adminClient = (stack: StackState) => userFor(stack, ADMIN_CLERK_USER_ID).client;

test.describe('store test mode: credentials, store and public profile', () => {
  test('a sandbox key puts the store in test mode everywhere; a live key takes it out again', async ({ provision, stack }) => {
    const shop = await provision({ products: ITEM });
    const storeMode = async () => (await shop.api.get<{ paymentsMode: string }>(`/stores/${shop.store.id}`)).paymentsMode;

    // Without credentials: no mode at all, and the public store is live
    expect(await credentialStatus(shop)).toMatchObject({ configured: false, mode: null });
    expect(await storeMode()).toBe('none');
    expect((await publicStore(stack, shop.slug)).testMode).toBe(false);

    const saved = await enablePayments(shop.api, shop.store.id, pagarmeKey(stack, 'test'));
    expect(saved.mode).toBe('test');
    const status = await credentialStatus(shop);
    expect(status).toMatchObject({ configured: true, mode: 'test' });
    expect(JSON.stringify(status)).not.toContain('sk_');
    expect(await storeMode()).toBe('test');
    expect((await shop.api.get<{ id: string; paymentsMode: string }[]>('/stores')).find((store) => store.id === shop.store.id)?.paymentsMode).toBe('test');
    // The public profile may be cached for up to 60 s by the layers in front of the API: poll, never sleep
    await expect.poll(async () => (await publicStore(stack, shop.slug)).testMode, { timeout: 70_000, message: 'public profile in test mode' }).toBe(true);

    const live = await enablePayments(shop.api, shop.store.id, pagarmeKey(stack, 'live'));
    expect(live.mode).toBe('live');
    expect(await credentialStatus(shop)).toMatchObject({ configured: true, mode: 'live' });
    expect(await storeMode()).toBe('live');
    await expect.poll(async () => (await publicStore(stack, shop.slug)).testMode, { timeout: 70_000, message: 'public profile back to live' }).toBe(false);
  });

  test('only the exact lowercase sk_test_ prefix means test: any other key is live', async ({ provision }) => {
    const shop = await provision({ products: ITEM });
    for (const [key, mode] of [
      ['SK_TEST_e2e_not_a_real_key', 'live'],
      ['rk_test_e2e_not_a_real_key', 'live'],
      ['sk_test_e2e_not_a_real_key', 'test'],
    ] as const) {
      expect((await enablePayments(shop.api, shop.store.id, key)).mode, key).toBe(mode);
    }
  });
});

test.describe('test orders', () => {
  test('a public checkout in a test store creates a test order, flagged on the checkout answer, the list, the detail and the buyer page', async ({ provision, stack }) => {
    const shop = await provision({ products: ITEM, paymentsMode: 'test' });
    const placed = await buy(stack, shop);
    expect(placed.isTest).toBe(true);
    // The payment link is still created (against the fake sandbox)
    expect(placed.checkoutUrl).toContain(stack.urls.pagarme);

    const summary = await orderOf(shop, placed);
    expect(summary.isTest).toBe(true);
    expect((await getOrder(shop.api, summary.id)).isTest).toBe(true);
    expect(await publicOrder(stack, placed.token)).toMatchObject({ reference: placed.reference, isTest: true });
  });

  test('a live store, and a store without a gateway, create live orders', async ({ provision, stack }) => {
    const live = await provision({ products: ITEM, paymentsMode: 'live' });
    const none = await provision({ products: ITEM });
    for (const shop of [live, none]) {
      const placed = await buy(stack, shop);
      expect(placed.isTest, shop.slug).toBe(false);
      expect((await orderOf(shop, placed)).isTest, shop.slug).toBe(false);
      expect(await publicOrder(stack, placed.token)).toMatchObject({ isTest: false });
    }
  });

  test('an order created by staff in a test store is live', async ({ provision, stack }) => {
    const shop = await provision({ products: ITEM, paymentsMode: 'test' });
    const publicOne = await buy(stack, shop);
    const staff = await createStaffOrder(shop);
    expect(staff.isTest).toBe(false);
    expect((await getOrder(shop.api, staff.id)).isTest).toBe(false);
    expect((await orderOf(shop, publicOne)).isTest).toBe(true);
  });

  test('?test=only / exclude / all are consistent with X-Total-Count; anything else is a 400', async ({ provision, stack }) => {
    const shop = await provision({ products: ITEM, paymentsMode: 'test' });
    const [first, second] = [await buy(stack, shop), await buy(stack, shop)];
    const staff = await createStaffOrder(shop);
    const testIds = [(await orderOf(shop, first)).id, (await orderOf(shop, second)).id].sort();

    const all = await filtered(shop, 'all');
    const only = await filtered(shop, 'only');
    const exclude = await filtered(shop, 'exclude');
    expect(all).toMatchObject({ status: 200, total: 3 });
    expect(only).toMatchObject({ status: 200, total: 2 });
    expect([...only.ids].sort()).toEqual(testIds);
    expect(exclude).toMatchObject({ status: 200, total: 1, ids: [staff.id] });
    expect(all.total).toBe(only.total + exclude.total);
    // No parameter = all: nothing disappears from the list by default
    const plain = await shop.api.raw('GET', '/orders');
    expect(Number(plain.headers.get('x-total-count'))).toBe(3);

    const bogus = await shop.api.raw('GET', '/orders?test=bogus');
    expect(bogus.status).toBe(400);
    // Pagination follows the filter
    const page = await shop.api.raw('GET', '/orders?test=only&limit=1&offset=1');
    expect(Number(page.headers.get('x-total-count'))).toBe(2);
    expect(await page.json()).toHaveLength(1);
  });

  test('switching the key to live: new orders are live, the old order stays a test order (the flag is never rewritten)', async ({ provision, stack }) => {
    const shop = await provision({ products: ITEM, paymentsMode: 'test' });
    const before = await buy(stack, shop);
    await connectGateway(stack, shop, 'live');
    const after = await buy(stack, shop);

    expect(before.isTest).toBe(true);
    expect(after.isTest).toBe(false);
    const oldOrder = await orderOf(shop, before);
    const newOrder = await orderOf(shop, after);
    expect(oldOrder.isTest).toBe(true);
    expect(newOrder.isTest).toBe(false);
    expect(await publicOrder(stack, before.token)).toMatchObject({ isTest: true });
    expect(await filtered(shop, 'only')).toMatchObject({ ids: [oldOrder.id] });
    expect(await filtered(shop, 'exclude')).toMatchObject({ ids: [newOrder.id] });

    // ...and back to a sandbox key: only orders from now on are test again
    await connectGateway(stack, shop, 'test');
    const again = await buy(stack, shop);
    expect(again.isTest).toBe(true);
    expect((await orderOf(shop, after)).isTest).toBe(false);
  });
});

test.describe('test orders and money', () => {
  test('the dashboard summary counts live orders and revenue only; test orders are counted apart', async ({ provision, stack }) => {
    const testShop = await provision({ products: ITEM, paymentsMode: 'test' });
    // Same tenant, second store: live
    const liveShop = await provisionStore(stack, { user: testShop.user, tenantId: testShop.tenantId, products: ITEM, paymentsMode: 'live' });

    const emptySummary = await dashboardSummary(testShop);
    expect(emptySummary.orders.testOrders).toBe(0);

    // A test order paid through the gateway webhook, another one marked paid by hand, a third one left unpaid
    const paidTest = await paidOrder(stack, testShop, testShop.gateway!);
    expect(paidTest.order).toMatchObject({ status: 'paid', isTest: true, totalCents: 20000 });
    const handPaid = await buy(stack, testShop);
    await testShop.api.post(`/orders/${(await orderOf(testShop, handPaid)).id}/mark-paid`);
    await buy(stack, testShop);

    const onlyTest = await dashboardSummary(testShop);
    expect(onlyTest.revenue).toEqual({ todayCents: 0, monthCents: 0, previousMonthCents: 0 });
    expect(onlyTest.orders.testOrders).toBe(3);
    expect(onlyTest.orders.byStatus).toEqual({ pending_payment: 0, paid: 0, in_fulfillment: 0, completed: 0, cancelled: 0 });
    expect(onlyTest.orders.awaitingShipment).toBe(0);

    // A live order of the same tenant is the only one that counts
    const paidLive = await paidOrder(stack, liveShop, liveShop.gateway!);
    expect(paidLive.order).toMatchObject({ status: 'paid', isTest: false });
    const mixed = await dashboardSummary(testShop);
    expect(mixed.revenue.monthCents).toBe(20000);
    expect(mixed.orders).toMatchObject({ testOrders: 3, awaitingShipment: 1 });
    expect(mixed.orders.byStatus).toMatchObject({ paid: 1, pending_payment: 0 });
  });

  test('a refund of a test order goes through the fake Pagar.me like any other, and its e-mail is marked [TESTE]', async ({ provision, stack }) => {
    const shop = await provision({ products: ITEM, storeName: 'Loja Teste', paymentsMode: 'test' });
    const paid = await paidOrder(stack, shop, shop.gateway!);
    expect(paid.order).toMatchObject({ isTest: true, status: 'paid' });

    const refund = await requestRefund(shop.api, paid.order.id, { amountCents: 5000 });
    expect(refund.status).toBe(201);
    expect(refund.body).toMatchObject({ amountCents: 5000, status: 'succeeded', source: 'gateway' });
    expect(await refundCallsFor(stack, paid.payment.chargeId)).toEqual([{ chargeId: paid.payment.chargeId, amountCents: 5000, reason: null, answered: 'refunded' }]);
    const after = await getOrder(shop.api, paid.order.id);
    expect(after).toMatchObject({ refundedCents: 5000, isTest: true });

    const refundMails = async () => (await inboxFor(stack, paid.buyerEmail)).filter((message) => /Estorno do pedido/.test(message.subject));
    await expect.poll(async () => (await refundMails()).length, { message: 'refund e-mail' }).toBe(1);
    const [mail] = await refundMails();
    expect(mail!.subject.startsWith('[TESTE] ')).toBe(true);
    expect(mail!.text).toContain(TEST_EMAIL_NOTICE);
  });

  // The Stripe revenue-percentage line (the fee base) only exists when the API runs with STRIPE_SECRET_KEY, a plan list and a
  // subscription that Stripe's webhook activated. This stack has no Stripe fake (billing is off: `GET /billing` has `enabled: false`
  // and no `upcomingFee`), so the exclusion cannot be observed from outside here. It is pinned by the API's own test suite.
  test.skip('a paid test order is not part of the platform fee base', () => {
    // intentionally empty: skipped, see the comment above
  });

  test('billing is off in this stack, so there is no fee base to look at (the reason for the skip above)', async ({ provision }) => {
    const shop = await provision({ products: ITEM, paymentsMode: 'test' });
    expect(await shop.api.get('/billing')).toMatchObject({ enabled: false, upcomingFee: null });
  });
});

test.describe('buyer e-mails of test orders (fake SMTP sink)', () => {
  const firstLine = (text: string) => text.split(/\r?\n/).find((line) => line.trim() !== '');

  test('the confirmation and the shipment e-mail of a test order are marked; a live order has no mark at all', async ({ provision, stack }) => {
    const testShop = await provision({ products: ITEM, storeName: 'Loja Teste', paymentsMode: 'test' });
    const liveShop = await provision({ products: ITEM, storeName: 'Loja Real', paymentsMode: 'live' });
    const testBuyer = `teste-${uniqueSuffix()}@e2e.test`;
    const liveBuyer = `real-${uniqueSuffix()}@e2e.test`;
    const testOrder = await buy(stack, testShop, testBuyer);
    const liveOrder = await buy(stack, liveShop, liveBuyer);

    await expect.poll(async () => (await inboxFor(stack, testBuyer)).length, { message: 'test order confirmation' }).toBe(1);
    await expect.poll(async () => (await inboxFor(stack, liveBuyer)).length, { message: 'live order confirmation' }).toBe(1);
    const [testMail] = await inboxFor(stack, testBuyer);
    expect(testMail!.subject.startsWith('[TESTE] ')).toBe(true);
    expect(testMail!.subject).toContain(testOrder.reference);
    expect(firstLine(testMail!.text)).toBe(TEST_EMAIL_NOTICE);
    expect(testMail!.html).toContain('pedido de TESTE');

    const [liveMail] = await inboxFor(stack, liveBuyer);
    expect(liveMail!.subject).toContain(liveOrder.reference);
    expect(liveMail!.subject).not.toContain('TESTE');
    expect(liveMail!.text).not.toMatch(/TESTE/i);
    expect(liveMail!.html).not.toMatch(/TESTE/i);

    // Shipment e-mails follow the order, not the store's current mode
    const detail = await getOrder(testShop.api, (await orderOf(testShop, testOrder)).id);
    await testShop.api.post(`/orders/${detail.id}/mark-paid`);
    await testShop.api.post(`/orders/${detail.id}/shipments`, { items: [{ orderItemId: detail.items[0]!.id, quantity: 1 }], carrier: 'Correios', trackingCode: 'AA123456789BR' });
    const [shipment] = (await getOrder(testShop.api, detail.id)).shipments;
    await testShop.api.patch(`/orders/${detail.id}/shipments/${shipment!.id}`, { status: 'posted' });
    const shipped = async () => (await inboxFor(stack, testBuyer)).filter((message) => /enviado/i.test(message.subject));
    await expect.poll(async () => (await shipped()).length, { message: 'shipping e-mail' }).toBe(1);
    expect((await shipped())[0]!.subject.startsWith('[TESTE] ')).toBe(true);
  });

  test('after the store goes live, an e-mail about an order placed in test mode is still marked, and new orders are not', async ({ provision, stack }) => {
    const shop = await provision({ products: ITEM, paymentsMode: 'test' });
    const buyer = `volta-${uniqueSuffix()}@e2e.test`;
    await buy(stack, shop, buyer);
    await connectGateway(stack, shop, 'live');
    await buy(stack, shop, buyer);

    await expect.poll(async () => (await inboxFor(stack, buyer)).length, { message: 'two confirmations' }).toBe(2);
    const subjects = (await inboxFor(stack, buyer)).map((message) => message.subject.startsWith('[TESTE] '));
    expect(subjects.sort()).toEqual([false, true]);
  });
});

test.describe('platform admin: test orders', () => {
  test('the tenant detail shows each store\'s paymentsMode and testOrders, and GMV leaves test orders out; the overview counts them apart', async ({ provision, stack }) => {
    const admin = adminClient(stack);
    const overview = () => admin.get<{ orders: { last7d: number; testLast7d: number } }>('/admin/overview');
    const before = await overview();

    const testShop = await provision({ products: ITEM, storeName: 'Loja Admin Teste', paymentsMode: 'test' });
    const liveShop = await provisionStore(stack, { user: testShop.user, tenantId: testShop.tenantId, products: ITEM, storeName: 'Loja Admin Real', paymentsMode: 'live' });
    const noneShop = await provisionStore(stack, { user: testShop.user, tenantId: testShop.tenantId, products: ITEM, storeName: 'Loja Admin Sem Gateway' });
    const paidTest = await paidOrder(stack, testShop, testShop.gateway!);
    await buy(stack, testShop);
    await paidOrder(stack, liveShop, liveShop.gateway!);
    await buy(stack, noneShop);

    const detail = await admin.get<{
      stores: { slug: string; paymentsMode: string; testOrders: number }[];
      testOrders: number;
      gmvByMonth: { month: string; gmvCents: number; orders: number }[];
    }>(`/admin/tenants/${testShop.tenantId}`);
    const bySlug = Object.fromEntries(detail.stores.map((store) => [store.slug, store]));
    expect(bySlug[testShop.slug]).toMatchObject({ paymentsMode: 'test', testOrders: 2 });
    expect(bySlug[liveShop.slug]).toMatchObject({ paymentsMode: 'live', testOrders: 0 });
    expect(bySlug[noneShop.slug]).toMatchObject({ paymentsMode: 'none', testOrders: 0 });
    expect(detail.testOrders).toBe(2);
    // GMV: only the paid live order (R$ 200,00), net of refunds
    expect(detail.gmvByMonth.reduce((sum, month) => sum + month.gmvCents, 0)).toBe(20000);
    expect(paidTest.order.isTest).toBe(true);

    const after = await overview();
    expect(after.orders.testLast7d).toBeGreaterThanOrEqual(before.orders.testLast7d + 2);
    // The live orders (the live and the gateway-less store) are in the live count, the two test orders are not
    expect(after.orders.last7d).toBeGreaterThanOrEqual(before.orders.last7d + 2);
  });
});
