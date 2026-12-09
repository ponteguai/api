import { ApiClient } from '../../lib/api.js';
import {
  connectGateway,
  paidOrder,
  postPagarmeWebhook,
  providerOrderAtGateway,
  refundCallsFor,
  requestRefund,
  settleAtGateway,
  type GatewayAccess,
  type PaidOrder,
} from '../../lib/gateway.js';
import { inboxFor } from '../../lib/inbox.js';
import { addMember } from '../../lib/members.js';
import { getOrder, listOrders, placeOrder, provisionStore, uniqueSuffix, type ProvisionedStore } from '../../lib/platform.js';
import type { StackState } from '../../lib/state.js';
import { expect, test } from '../fixtures/api.js';

const ITEM = [{ name: 'Fone Premium', priceCents: 10000 }];

/** A store with one R$ 100,00 product and the gateway connected; orders of 2 units are R$ 200,00. */
async function gatewayShop(provision: (options?: Parameters<typeof provisionStore>[1]) => Promise<ProvisionedStore>, stack: StackState, settings: Record<string, unknown> = {}) {
  const shop = await provision({ products: ITEM, storeName: 'Loja Estorno', settings: { contactEmail: 'contato@lojaestorno.e2e', ...settings } });
  return { shop, access: await connectGateway(stack, shop) };
}

const refundMails = async (stack: StackState, buyer: string) => (await inboxFor(stack, buyer)).filter((message) => /^Estorno do pedido/.test(message.subject));
const payments = (shop: ProvisionedStore, orderId: string) => shop.api.get<{ status: string; amountCents: number }[]>(`/orders/${orderId}/payments`);
const publicOrder = (stack: StackState, token: string) =>
  new ApiClient(stack.urls.api).get<{ payment: { status: string }; refund: { status: string; refundedCents: number; pendingCents: number } | null }>(`/public/orders/${token}`, { anonymous: true });

test.describe('refunds through the gateway (fake Pagar.me)', () => {
  test('a full refund returns the whole order, updates order, payment and public page, and e-mails the buyer once', async ({ provision, stack }) => {
    const { shop, access } = await gatewayShop(provision, stack);
    const paid = await paidOrder(stack, shop, access);
    expect(paid.order).toMatchObject({ status: 'paid', totalCents: 20000, refundedCents: 0 });

    const refund = await requestRefund(shop.api, paid.order.id, { reason: 'out_of_stock', note: 'Sem estoque' });
    expect(refund.status).toBe(201);
    expect(refund.replayed).toBe(false);
    expect(refund.body).toMatchObject({ amountCents: 20000, reason: 'out_of_stock', note: 'Sem estoque', status: 'succeeded', source: 'gateway', chargeRef: paid.payment.chargeId });

    // The gateway was asked once, for the whole amount, on the paid charge
    expect(await refundCallsFor(stack, paid.payment.chargeId)).toEqual([{ chargeId: paid.payment.chargeId, amountCents: 20000, reason: null, answered: 'refunded' }]);
    expect((await getOrder(shop.api, paid.order.id)).refundedCents).toBe(20000);
    expect((await payments(shop, paid.order.id)).map((payment) => payment.status)).toEqual(['refunded']);
    expect(await publicOrder(stack, paid.placed.token)).toMatchObject({ payment: { status: 'refunded' }, refund: { status: 'full', refundedCents: 20000, pendingCents: 0 } });
    expect(await shop.api.get(`/orders/${paid.order.id}/refunds`)).toMatchObject([{ id: refund.body.id, status: 'succeeded' }]);

    // Exactly one buyer e-mail, under the store's name, with the amount
    await expect.poll(async () => (await refundMails(stack, paid.buyerEmail)).length, { message: 'refund e-mail' }).toBe(1);
    const [mail] = await refundMails(stack, paid.buyerEmail);
    expect(mail!.subject).toContain(paid.placed.reference);
    expect(mail!.from).toContain('Loja Estorno');
    expect(mail!.replyTo).toContain('contato@lojaestorno.e2e');
    expect(mail!.text.replace(/\u00a0/g, ' ')).toContain('R$ 200,00');
  });

  test('two partial refunds add up, and the rest closes the order as refunded', async ({ provision, stack }) => {
    const { shop, access } = await gatewayShop(provision, stack);
    const paid = await paidOrder(stack, shop, access);

    const first = await requestRefund(shop.api, paid.order.id, { amountCents: 5000 });
    expect(first.body).toMatchObject({ amountCents: 5000, status: 'succeeded' });
    expect((await payments(shop, paid.order.id))[0]!.status).toBe('partially_refunded');
    const second = await requestRefund(shop.api, paid.order.id, { amountCents: 7000, reason: 'duplicate' });
    expect(second.body).toMatchObject({ amountCents: 7000, status: 'succeeded' });
    expect((await getOrder(shop.api, paid.order.id)).refundedCents).toBe(12000);
    expect(await publicOrder(stack, paid.placed.token)).toMatchObject({ payment: { status: 'partially_refunded' }, refund: { status: 'partial', refundedCents: 12000 } });

    // No amount = everything that is left
    const rest = await requestRefund(shop.api, paid.order.id, {});
    expect(rest.body).toMatchObject({ amountCents: 8000, status: 'succeeded' });
    expect((await payments(shop, paid.order.id))[0]!.status).toBe('refunded');
    expect(await publicOrder(stack, paid.placed.token)).toMatchObject({ refund: { status: 'full', refundedCents: 20000 } });
    expect((await refundCallsFor(stack, paid.payment.chargeId)).map((call) => call.amountCents)).toEqual([5000, 7000, 8000]);

    // One e-mail per refund
    await expect.poll(async () => (await refundMails(stack, paid.buyerEmail)).length).toBe(3);
    // The list is newest first
    expect(((await shop.api.get<{ amountCents: number }[]>(`/orders/${paid.order.id}/refunds`)).map((refund) => refund.amountCents))).toEqual([8000, 7000, 5000]);
    // And the orders list shows what was refunded
    const listed = (await shop.api.get<{ id: string; refundedCents: number }[]>('/orders')).find((order) => order.id === paid.order.id);
    expect(listed?.refundedCents).toBe(20000);
  });

  test('refunding more than what was paid is rejected without calling the gateway, and nothing is left after a full refund', async ({ provision, stack }) => {
    const { shop, access } = await gatewayShop(provision, stack);
    const paid = await paidOrder(stack, shop, access);

    const tooMuch = await requestRefund(shop.api, paid.order.id, { amountCents: 20001 });
    expect(tooMuch.status).toBe(422);
    expect(tooMuch.body.error).toMatchObject({ code: 'business_rule_violation' });
    expect(tooMuch.body.error?.message).toMatch(/more than what is still refundable/);

    await requestRefund(shop.api, paid.order.id, { amountCents: 15000 });
    const overRest = await requestRefund(shop.api, paid.order.id, { amountCents: 5001 });
    expect(overRest.status).toBe(422);
    const exact = await requestRefund(shop.api, paid.order.id, { amountCents: 5000 });
    expect(exact.status).toBe(201);
    const nothingLeft = await requestRefund(shop.api, paid.order.id, { amountCents: 1 });
    expect(nothingLeft.status).toBe(422);
    expect(nothingLeft.body.error?.message).toMatch(/nothing is left to refund/);

    expect((await refundCallsFor(stack, paid.payment.chargeId)).map((call) => call.amountCents)).toEqual([15000, 5000]);
    expect((await getOrder(shop.api, paid.order.id)).refundedCents).toBe(20000);
  });

  test('input is validated: Idempotency-Key required, positive integer amount, known reason', async ({ provision, stack }) => {
    const { shop, access } = await gatewayShop(provision, stack);
    const paid = await paidOrder(stack, shop, access);
    const post = (body: unknown, headers: Record<string, string>) => shop.api.raw('POST', `/orders/${paid.order.id}/refunds`, { body, headers });

    expect((await post({ reason: 'other' }, {})).status).toBe(400);
    expect((await post({ reason: 'other' }, { 'idempotency-key': 'short' })).status).toBe(400);
    expect((await post({ reason: 'other', amountCents: 0 }, { 'idempotency-key': 'valid-key-0001' })).status).toBe(400);
    expect((await post({ reason: 'other', amountCents: 10.5 }, { 'idempotency-key': 'valid-key-0002' })).status).toBe(400);
    expect((await post({ reason: 'because' }, { 'idempotency-key': 'valid-key-0003' })).status).toBe(400);
    expect((await post({}, { 'idempotency-key': 'valid-key-0004' })).status).toBe(400);
    expect((await shop.api.raw('POST', `/orders/00000000-0000-4000-8000-000000000000/refunds`, { body: { reason: 'other' }, headers: { 'idempotency-key': 'valid-key-0005' } })).status).toBe(404);
    expect(await refundCallsFor(stack, paid.payment.chargeId)).toEqual([]);
  });

  test('the same Idempotency-Key replays the same refund without a second gateway call; another body with that key is a conflict', async ({ provision, stack }) => {
    const { shop, access } = await gatewayShop(provision, stack);
    const paid = await paidOrder(stack, shop, access);
    const key = 'idempotent-refund-0001';

    const first = await requestRefund(shop.api, paid.order.id, { amountCents: 6000 }, key);
    const replay = await requestRefund(shop.api, paid.order.id, { amountCents: 6000 }, key);
    expect(first.replayed).toBe(false);
    expect(replay.replayed).toBe(true);
    expect(replay.body.id).toBe(first.body.id);
    expect(replay.body).toMatchObject({ amountCents: 6000, status: 'succeeded' });

    const conflict = await requestRefund(shop.api, paid.order.id, { amountCents: 7000 }, key);
    expect(conflict.status).toBe(409);
    const otherReason = await requestRefund(shop.api, paid.order.id, { amountCents: 6000, reason: 'fraud' }, key);
    expect(otherReason.status).toBe(409);

    expect((await refundCallsFor(stack, paid.payment.chargeId)).map((call) => call.amountCents)).toEqual([6000]);
    expect((await getOrder(shop.api, paid.order.id)).refundedCents).toBe(6000);
    // The replay did not send a second e-mail
    await expect.poll(async () => (await refundMails(stack, paid.buyerEmail)).length).toBe(1);
  });

  test('only owners and admins may refund: operators and support get 403, and nothing is sent to the gateway', async ({ provision, stack }) => {
    const { shop, access } = await gatewayShop(provision, stack);
    const paid = await paidOrder(stack, shop, access);
    const operator = await addMember(stack, shop, 'operator');
    const support = await addMember(stack, shop, 'support');
    const admin = await addMember(stack, shop, 'admin');

    for (const client of [operator, support]) {
      const denied = await requestRefund(client, paid.order.id, { amountCents: 1000 });
      expect(denied.status).toBe(403);
      expect(denied.body.error?.code).toBe('forbidden');
    }
    expect(await refundCallsFor(stack, paid.payment.chargeId)).toEqual([]);
    // Operators can still read the refunds, an admin can issue one
    expect((await operator.raw('GET', `/orders/${paid.order.id}/refunds`)).status).toBe(200);
    expect((await requestRefund(admin, paid.order.id, { amountCents: 1000 })).status).toBe(201);
  });

  test('an unpaid order cannot be refunded', async ({ provision, stack }) => {
    const { shop } = await gatewayShop(provision, stack);
    const buyer = `comprador-${Date.now()}@e2e.test`;
    const placed = await placeOrder(stack, shop.slug, [{ productId: shop.products[0]!.id, quantity: 1 }], { email: buyer });
    const [summary] = await listOrders(shop.api);
    expect(summary!.id.slice(0, 8).toUpperCase()).toBe(placed.reference);

    const result = await requestRefund(shop.api, summary!.id, { amountCents: 1000 });
    expect(result.status).toBe(422);
    expect(result.body.error?.message).toMatch(/only paid orders/);
    const manual = await requestRefund(shop.api, summary!.id, { amountCents: 1000, manual: true });
    expect(manual.status).toBe(422);
  });

  test('without credentials for the gateway, a gateway refund says what to do (manual refunds still work)', async ({ provision, stack }) => {
    const shop = await provision({ products: ITEM });
    const buyer = `comprador-${Date.now()}@e2e.test`;
    await placeOrder(stack, shop.slug, [{ productId: shop.products[0]!.id, quantity: 1 }], { email: buyer });
    const [summary] = await listOrders(shop.api);
    await shop.api.post(`/orders/${summary!.id}/mark-paid`);

    const gateway = await requestRefund(shop.api, summary!.id, { amountCents: 1000 });
    expect(gateway.status).toBe(422);
    expect(gateway.body.error).toMatchObject({ code: 'refund_not_supported' });
    expect(gateway.body.error?.message).toMatch(/manual/);
    const manual = await requestRefund(shop.api, summary!.id, { amountCents: 1000, manual: true });
    expect(manual.body).toMatchObject({ source: 'manual', status: 'succeeded' });
  });
});

test.describe('boleto, pending and failing refunds', () => {
  test('a boleto cannot be refunded through the gateway (refund_not_supported, replayed on retry), the operator records it manually', async ({ provision, stack }) => {
    const { shop, access } = await gatewayShop(provision, stack);
    const paid = await paidOrder(stack, shop, access, { method: 'boleto' });
    const key = 'boleto-refund-0001';

    const attempt = await requestRefund(shop.api, paid.order.id, { amountCents: 4000 }, key);
    expect(attempt.status).toBe(422);
    expect(attempt.body.error).toMatchObject({ code: 'refund_not_supported' });
    expect(attempt.body.error?.message).toMatch(/boleto/);
    // The gateway was never asked to cancel the charge, and the order is intact
    expect(await refundCallsFor(stack, paid.payment.chargeId)).toEqual([]);
    expect((await getOrder(shop.api, paid.order.id)).refundedCents).toBe(0);

    // The same key replays the same error (a failed attempt keeps its answer)
    const replay = await requestRefund(shop.api, paid.order.id, { amountCents: 4000 }, key);
    expect(replay.status).toBe(422);
    expect(replay.body.error?.code).toBe('refund_not_supported');
    const listed = await shop.api.get<{ status: string; failureCode: string }[]>(`/orders/${paid.order.id}/refunds`);
    expect(listed).toMatchObject([{ status: 'failed', failureCode: 'refund_not_supported' }]);

    // Refunded at the buyer's bank and recorded by hand: no gateway call, no pending state
    const manual = await requestRefund(shop.api, paid.order.id, { amountCents: 4000, manual: true, note: 'Devolvido por TED' });
    expect(manual.status).toBe(201);
    expect(manual.body).toMatchObject({ source: 'manual', status: 'succeeded', amountCents: 4000, note: 'Devolvido por TED' });
    expect(await refundCallsFor(stack, paid.payment.chargeId)).toEqual([]);
    expect((await getOrder(shop.api, paid.order.id)).refundedCents).toBe(4000);
    expect((await payments(shop, paid.order.id))[0]!.status).toBe('partially_refunded');
    await expect.poll(async () => (await refundMails(stack, paid.buyerEmail)).length).toBe(1);

    // The rest, by hand as well
    const rest = await requestRefund(shop.api, paid.order.id, { manual: true });
    expect(rest.body.amountCents).toBe(16000);
    expect((await payments(shop, paid.order.id))[0]!.status).toBe('refunded');
  });

  test('a pending Pix refund reserves its amount and is completed by the charge.refunded webhook, with one e-mail', async ({ provision, stack }) => {
    const { shop, access } = await gatewayShop(provision, stack);
    const paid = await paidOrder(stack, shop, access, { method: 'pix', refundMode: 'pending' });

    const refund = await requestRefund(shop.api, paid.order.id, { amountCents: 8000 });
    expect(refund.status).toBe(201);
    expect(refund.body).toMatchObject({ status: 'pending', amountCents: 8000 });
    expect((await refundCallsFor(stack, paid.payment.chargeId)).map((call) => call.answered)).toEqual(['pending_refund']);
    // Nothing returned yet; the buyer is told it is in progress; the amount is reserved
    expect((await getOrder(shop.api, paid.order.id)).refundedCents).toBe(0);
    expect(await publicOrder(stack, paid.placed.token)).toMatchObject({ payment: { status: 'paid' }, refund: { status: 'pending', refundedCents: 0, pendingCents: 8000 } });
    const reserved = await requestRefund(shop.api, paid.order.id, { amountCents: 12001 });
    expect(reserved.status).toBe(422);
    expect((await refundMails(stack, paid.buyerEmail)).length).toBe(0);

    // The gateway finally returns the money and tells us, the way Pagar.me does: charge.refunded + Basic auth
    await settleAtGateway(stack, paid.payment.providerOrderId);
        const eventId = `hook_${uniqueSuffix()}`;
    const hook = await postPagarmeWebhook(stack, shop, access, 'charge.refunded', { id: paid.payment.chargeId, order: { id: paid.payment.providerOrderId } }, eventId);
    expect(hook).toMatchObject({ status: 200, body: { received: true, handled: true } });

    expect((await shop.api.get<{ status: string }[]>(`/orders/${paid.order.id}/refunds`)).map((item) => item.status)).toEqual(['succeeded']);
    expect((await getOrder(shop.api, paid.order.id)).refundedCents).toBe(8000);
    expect((await payments(shop, paid.order.id))[0]!.status).toBe('partially_refunded');
    expect(await publicOrder(stack, paid.placed.token)).toMatchObject({ refund: { status: 'partial', refundedCents: 8000, pendingCents: 0 } });
    await expect.poll(async () => (await refundMails(stack, paid.buyerEmail)).length).toBe(1);

    // The same event delivered again is a duplicate: no second e-mail, nothing changes
    const duplicate = await postPagarmeWebhook(stack, shop, access, 'charge.refunded', { id: paid.payment.chargeId, order: { id: paid.payment.providerOrderId } }, eventId);
    expect(duplicate.body.handled).toBe(false);
    // A different event for the same state is idempotent too (it works from the gateway's absolute total)
    const again = await postPagarmeWebhook(stack, shop, access, 'charge.partial_canceled', { id: paid.payment.chargeId, order: { id: paid.payment.providerOrderId } });
    expect(again.body.handled).toBe(true);
    expect((await getOrder(shop.api, paid.order.id)).refundedCents).toBe(8000);
    expect(await shop.api.get<unknown[]>(`/orders/${paid.order.id}/refunds`)).toHaveLength(1);
    expect(await providerOrderAtGateway(stack, paid.payment.providerOrderId)).toMatchObject({ canceledCents: 8000, pendingCents: 0 });
    expect((await refundMails(stack, paid.buyerEmail)).length).toBe(1);
  });

  test('money returned directly at the gateway is recorded as an external refund by the webhook', async ({ provision, stack }) => {
    const { shop, access } = await gatewayShop(provision, stack);
    const paid = await paidOrder(stack, shop, access);

    await settleAtGateway(stack, paid.payment.providerOrderId, 4000);
    const hook = await postPagarmeWebhook(stack, shop, access, 'charge.partial_canceled', { id: paid.payment.chargeId, order: { id: paid.payment.providerOrderId } });
    expect(hook.body.handled).toBe(true);

    const refunds = await shop.api.get<{ source: string; amountCents: number; status: string }[]>(`/orders/${paid.order.id}/refunds`);
    expect(refunds).toMatchObject([{ source: 'external', amountCents: 4000, status: 'succeeded' }]);
    expect((await getOrder(shop.api, paid.order.id)).refundedCents).toBe(4000);
    expect(await publicOrder(stack, paid.placed.token)).toMatchObject({ refund: { status: 'partial', refundedCents: 4000 } });
  });

  test('the refund webhook never trusts its caller: wrong credentials, unknown stores and orders of other stores change nothing', async ({ provision, stack }) => {
    const { shop, access } = await gatewayShop(provision, stack);
    const paid = await paidOrder(stack, shop, access, { method: 'pix', refundMode: 'pending' });
    await requestRefund(shop.api, paid.order.id, { amountCents: 3000 });
    await settleAtGateway(stack, paid.payment.providerOrderId);
    const data = { id: paid.payment.chargeId, order: { id: paid.payment.providerOrderId } };

    const wrong: GatewayAccess = { username: access.username, password: 'not-the-password' };
    expect((await postPagarmeWebhook(stack, shop, wrong, 'charge.refunded', data)).status).toBe(401);
    const anonymous = await new ApiClient(stack.urls.api).raw('POST', `/webhooks/pagarme/${shop.store.id}`, { anonymous: true, body: { type: 'charge.refunded', data } });
    expect(anonymous.status).toBe(401);
    // Another store's credentials cannot touch this store's order
    const other = await gatewayShop(provision, stack);
    const crossStore = await postPagarmeWebhook(stack, other.shop, other.access, 'charge.refunded', data);
    expect(crossStore.body.handled).toBe(false);
    expect((await getOrder(shop.api, paid.order.id)).refundedCents).toBe(0);
    expect((await shop.api.get<{ status: string }[]>(`/orders/${paid.order.id}/refunds`))[0]!.status).toBe('pending');

    // The right credentials settle it
    expect((await postPagarmeWebhook(stack, shop, access, 'charge.refunded', data)).body.handled).toBe(true);
    expect((await getOrder(shop.api, paid.order.id)).refundedCents).toBe(3000);
  });

  test('a gateway that rejects the cancellation leaves the order intact and the refund failed; a gateway outage answers 502', async ({ provision, stack }) => {
    const { shop, access } = await gatewayShop(provision, stack);
    const rejected = await paidOrder(stack, shop, access, { refundMode: 'reject' });
    const rejection = await requestRefund(shop.api, rejected.order.id, { amountCents: 5000 });
    expect(rejection.status).toBe(502);
    expect(rejection.body.error?.code).toBe('gateway_error');
    expect((await getOrder(shop.api, rejected.order.id)).refundedCents).toBe(0);
    expect(await shop.api.get(`/orders/${rejected.order.id}/refunds`)).toMatchObject([{ status: 'failed', failureCode: 'gateway_rejected' }]);
    expect(await publicOrder(stack, rejected.placed.token)).toMatchObject({ refund: null });
    expect((await refundMails(stack, rejected.buyerEmail)).length).toBe(0);

    const down = await paidOrder(stack, shop, access, { refundMode: 'error' });
    const outage = await requestRefund(shop.api, down.order.id, { amountCents: 5000 });
    expect(outage.status).toBe(502);
    expect((await getOrder(shop.api, down.order.id)).refundedCents).toBe(0);
    // The failed attempts freed their reservation: a manual refund of everything is still possible
    expect((await requestRefund(shop.api, down.order.id, { manual: true })).body.amountCents).toBe(20000);
  });
});

test.describe('refund e-mails', () => {
  test('a store that turned refund e-mails off does not notify its buyers, while other stores still do', async ({ provision, stack }) => {
    const quiet = await gatewayShop(provision, stack, { notifyBuyersOnRefund: false });
    expect(await quiet.shop.api.get(`/stores/${quiet.shop.store.id}`)).toMatchObject({ notifyBuyersOnRefund: false });
    // Same tenant, a second store with the default: its e-mail proves the earlier mail had its chance to be sent
    const chattyShop = await provisionStore(stack, { user: quiet.shop.user, tenantId: quiet.shop.tenantId, products: ITEM, storeName: 'Loja Falante' });
    const chattyAccess = await connectGateway(stack, chattyShop);

    const quietOrder = await paidOrder(stack, quiet.shop, quiet.access);
    expect((await requestRefund(quiet.shop.api, quietOrder.order.id, { amountCents: 2000 })).status).toBe(201);
    const chattyOrder: PaidOrder = await paidOrder(stack, chattyShop, chattyAccess);
    await requestRefund(chattyShop.api, chattyOrder.order.id, { amountCents: 2000 });

    await expect.poll(async () => (await refundMails(stack, chattyOrder.buyerEmail)).length).toBe(1);
    expect(await refundMails(stack, quietOrder.buyerEmail)).toEqual([]);
    // The refund itself is recorded and shown to the buyer on the order page
    expect((await getOrder(quiet.shop.api, quietOrder.order.id)).refundedCents).toBe(2000);
    expect(await publicOrder(stack, quietOrder.placed.token)).toMatchObject({ refund: { status: 'partial', refundedCents: 2000 } });
  });
});
