import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';
import { BusinessRuleError, ConflictError, GatewayError, GatewayRejectedError, NotFoundError, RefundNotSupportedError, ValidationError } from '../../../shared/domain/errors';
import { InMemoryOrders, passThroughRunner } from '../../orders/application/testing/in-memory';
import { Order } from '../../orders/domain/order';
import type { ProviderCharge } from '../domain/payment';
import { ListOrderRefunds, RefundReconciler, RequestRefund } from './refund-use-cases';
import { FakePaymentGateway, InMemoryCredentials, InMemoryPayments, InMemoryRefunds, plainVault, RecordingRefundNotifier } from './testing/in-memory';
import { secretPurpose } from './use-cases';

const TENANT = randomUUID();
const STORE = randomUUID();
const NOW = new Date('2026-03-01T12:00:00Z');
const clock = { newId: () => randomUUID(), now: () => NOW };
const ACTOR = { userId: randomUUID() };
const KEY = (n: number | string) => `refund-key-${n}`;

async function setup(options: { paid?: boolean; method?: string; viaGateway?: boolean } = {}) {
  const orders = new InMemoryOrders();
  const refunds = new InMemoryRefunds(orders);
  const payments = new InMemoryPayments();
  const credentials = new InMemoryCredentials();
  const gateway = new FakePaymentGateway();
  const notifier = new RecordingRefundNotifier();
  const order = Order.create(
    { id: randomUUID(), tenantId: TENANT, storeId: STORE, customerId: randomUUID(), items: [{ productId: null, description: 'Capinha', quantity: 2, unitPriceCents: 5_000 }] },
    () => randomUUID(),
    NOW,
  );
  if (options.paid !== false) order.markPaid(NOW);
  await orders.insert(order);
  const total = order.toSnapshot().totalCents;
  const charge: ProviderCharge = { id: 'ch_1', status: 'paid', paymentMethod: options.method ?? 'credit_card', amountCents: total, paidAmountCents: total, canceledAmountCents: 0 };
  gateway.providerOrder = { id: 'or_1', code: order.id, status: 'paid', amountCents: total, charges: [charge] };
  await credentials.upsert({
    id: randomUUID(), tenantId: TENANT, storeId: STORE, provider: 'pagarme',
    secretCiphertext: await plainVault.encrypt('sk_test_refund_secret', { tenantId: TENANT, purpose: secretPurpose('pagarme', STORE) }),
    publicKey: null, mode: 'test', webhookUsername: 'wh', webhookPasswordHash: 'x', createdAt: NOW, updatedAt: NOW,
  });
  if (options.viaGateway !== false) {
    await payments.insert({
      id: randomUUID(), tenantId: TENANT, orderId: order.id, storeId: STORE, provider: 'pagarme', providerLinkId: 'pl_1', providerOrderId: 'or_1',
      checkoutUrl: null, status: 'paid', amountCents: total, expiresAt: null, createdAt: NOW, updatedAt: NOW,
    });
  }
  const refund = new RequestRefund(passThroughRunner, orders, credentials, payments, refunds, gateway, plainVault, notifier, clock);
  const reconciler = new RefundReconciler(refunds, payments, clock);
  const snapshot = async () => (await orders.findById(order.id))!.toSnapshot();
  const paymentStatus = () => payments.rows[0]?.status;
  return { orders, refunds, payments, gateway, notifier, order, total, refund, reconciler, snapshot, paymentStatus, charge };
}

describe('RequestRefund', () => {
  it('refunds a paid order in full through the tenant\'s own key, and updates order, payment and buyer notice together', async () => {
    const ctx = await setup();
    const result = await ctx.refund.execute(TENANT, ACTOR, ctx.order.id, KEY(1), { reason: 'customer_request', note: 'Desistiu da compra' });
    assert.equal(result.replayed, false);
    assert.deepEqual([result.refund.status, result.refund.amountCents, result.refund.source, result.refund.requestedBy], ['succeeded', ctx.total, 'gateway', ACTOR.userId]);
    assert.deepEqual(ctx.gateway.refundCalls, [{ secretKey: 'sk_test_refund_secret', chargeId: 'ch_1', request: { amountCents: ctx.total, reasonCode: undefined } }]);
    assert.equal((await ctx.snapshot()).refundedCents, ctx.total);
    assert.equal(ctx.paymentStatus(), 'refunded');
    assert.equal(ctx.notifier.notices.length, 1);
  });

  it('allows repeated partial refunds until the total is reached, and then no more', async () => {
    const ctx = await setup();
    await ctx.refund.execute(TENANT, ACTOR, ctx.order.id, KEY(1), { amountCents: 3_000, reason: 'out_of_stock' });
    assert.equal(ctx.paymentStatus(), 'partially_refunded');
    await ctx.refund.execute(TENANT, ACTOR, ctx.order.id, KEY(2), { amountCents: 2_000, reason: 'duplicate' });
    assert.equal((await ctx.snapshot()).refundedCents, 5_000);
    assert.equal(ctx.paymentStatus(), 'partially_refunded');
    // "everything that is left"
    const rest = await ctx.refund.execute(TENANT, ACTOR, ctx.order.id, KEY(3), { reason: 'other' });
    assert.equal(rest.refund.amountCents, 5_000);
    assert.equal(ctx.paymentStatus(), 'refunded');
    await assert.rejects(ctx.refund.execute(TENANT, ACTOR, ctx.order.id, KEY(4), { amountCents: 1, reason: 'other' }), BusinessRuleError);
    assert.equal(ctx.gateway.refundCalls.length, 3, 'the refused request never reached the gateway');
  });

  it('refuses over-refunds, unpaid orders and unknown orders before talking to the gateway', async () => {
    const ctx = await setup();
    await assert.rejects(ctx.refund.execute(TENANT, ACTOR, ctx.order.id, KEY(1), { amountCents: ctx.total + 1, reason: 'other' }), /more than what is still refundable/);
    const unpaid = await setup({ paid: false });
    await assert.rejects(unpaid.refund.execute(TENANT, ACTOR, unpaid.order.id, KEY(1), { reason: 'other' }), /only paid orders/);
    await assert.rejects(ctx.refund.execute(TENANT, ACTOR, randomUUID(), KEY(1), { reason: 'other' }), NotFoundError);
    assert.equal(ctx.gateway.refundCalls.length + unpaid.gateway.refundCalls.length, 0);
    assert.equal(ctx.refunds.rows.length, 0, 'nothing is stored for a request that was refused');
  });

  it('validates the input: key header, reason, amount, note', async () => {
    const ctx = await setup();
    for (const key of [undefined, '', 'short', 'has spaces in it', 'x'.repeat(129)]) {
      await assert.rejects(ctx.refund.execute(TENANT, ACTOR, ctx.order.id, key, { reason: 'other' }), ValidationError, `key ${String(key)}`);
    }
    for (const bad of [{}, { reason: 'because' }, { reason: 'other', amountCents: 0 }, { reason: 'other', amountCents: -5 }, { reason: 'other', amountCents: 1.5 }, { reason: 'other', amountCents: '10' }, { reason: 'other', manual: 'yes' }, { reason: 'other', note: 'x'.repeat(501) }]) {
      await assert.rejects(ctx.refund.execute(TENANT, ACTOR, ctx.order.id, KEY(1), bad), ValidationError, JSON.stringify(bad));
    }
    await assert.rejects(ctx.refund.execute(TENANT, ACTOR, 'not-a-uuid', KEY(1), { reason: 'other' }), ValidationError);
  });

  it('replays an Idempotency-Key without a second gateway call, and rejects the key for a different refund', async () => {
    const ctx = await setup();
    const first = await ctx.refund.execute(TENANT, ACTOR, ctx.order.id, KEY(1), { amountCents: 1_000, reason: 'other' });
    const again = await ctx.refund.execute(TENANT, ACTOR, ctx.order.id, KEY(1), { amountCents: 1_000, reason: 'other' });
    assert.deepEqual([again.replayed, again.refund.id], [true, first.refund.id]);
    const withoutAmount = await ctx.refund.execute(TENANT, ACTOR, ctx.order.id, KEY(1), { reason: 'other' });
    assert.equal(withoutAmount.replayed, true, 'an omitted amount does not conflict with what the key already did');
    assert.equal(ctx.gateway.refundCalls.length, 1);
    assert.equal((await ctx.snapshot()).refundedCents, 1_000);
    assert.equal(ctx.notifier.notices.length, 1, 'the buyer is told once');
    await assert.rejects(ctx.refund.execute(TENANT, ACTOR, ctx.order.id, KEY(1), { amountCents: 2_000, reason: 'other' }), ConflictError);
    await assert.rejects(ctx.refund.execute(TENANT, ACTOR, ctx.order.id, KEY(1), { amountCents: 1_000, reason: 'fraud' }), ConflictError);
  });

  it('sends the fraud cancellation code only for fraud refunds', async () => {
    const ctx = await setup();
    await ctx.refund.execute(TENANT, ACTOR, ctx.order.id, KEY(1), { amountCents: 100, reason: 'fraud' });
    assert.equal(ctx.gateway.refundCalls[0]!.request.reasonCode, '4352');
  });

  it('cannot refund a boleto through the gateway: stores a clear failure, leaves the order intact and replays the same error', async () => {
    const ctx = await setup({ method: 'boleto' });
    await assert.rejects(ctx.refund.execute(TENANT, ACTOR, ctx.order.id, KEY(1), { reason: 'customer_request' }), (error: Error) => error instanceof RefundNotSupportedError && /manual/.test(error.message));
    assert.equal(ctx.gateway.refundCalls.length, 0);
    assert.equal((await ctx.snapshot()).refundedCents, 0);
    assert.equal(ctx.paymentStatus(), 'paid');
    assert.deepEqual(ctx.refunds.rows.map((row) => [row.status, row.failureCode]), [['failed', 'refund_not_supported']]);
    await assert.rejects(ctx.refund.execute(TENANT, ACTOR, ctx.order.id, KEY(1), { reason: 'customer_request' }), RefundNotSupportedError);
    // the failed attempt does not hold the amount: the operator records the manual refund with a new key
    const manual = await ctx.refund.execute(TENANT, ACTOR, ctx.order.id, KEY(2), { reason: 'customer_request', manual: true, note: 'PIX devolvido pelo banco' });
    assert.deepEqual([manual.refund.source, manual.refund.status, (await ctx.snapshot()).refundedCents], ['manual', 'succeeded', ctx.total]);
    assert.equal(ctx.paymentStatus(), 'refunded');
    assert.equal(ctx.notifier.notices.length, 1);
  });

  it('orders paid outside the gateway can only be refunded manually', async () => {
    const ctx = await setup({ viaGateway: false });
    await assert.rejects(ctx.refund.execute(TENANT, ACTOR, ctx.order.id, KEY(1), { reason: 'other' }), RefundNotSupportedError);
    const manual = await ctx.refund.execute(TENANT, ACTOR, ctx.order.id, KEY(2), { amountCents: 2_500, reason: 'other', manual: true });
    assert.equal(manual.refund.status, 'succeeded');
    assert.equal((await ctx.snapshot()).refundedCents, 2_500);
  });

  it('a gateway refusal keeps the order intact, frees the amount and is stored without provider details', async () => {
    const ctx = await setup();
    ctx.gateway.nextRefund = 'reject';
    await assert.rejects(ctx.refund.execute(TENANT, ACTOR, ctx.order.id, KEY(1), { reason: 'other' }), GatewayRejectedError);
    assert.equal((await ctx.snapshot()).refundedCents, 0);
    assert.equal(ctx.paymentStatus(), 'paid');
    assert.equal(ctx.notifier.notices.length, 0);
    assert.deepEqual(ctx.refunds.rows.map((row) => [row.status, row.failureCode, row.gatewayRef]), [['failed', 'gateway_rejected', null]]);
    ctx.gateway.nextRefund = 'apply';
    const retry = await ctx.refund.execute(TENANT, ACTOR, ctx.order.id, KEY(2), { reason: 'other' });
    assert.equal(retry.refund.amountCents, ctx.total, 'the failed attempt reserved nothing');
  });

  it('after an unclear answer it reads the charge back: money moved = succeeded, nothing moved = failed', async () => {
    const moved = await setup();
    moved.gateway.nextRefund = 'unreachable_but_applied';
    const result = await moved.refund.execute(TENANT, ACTOR, moved.order.id, KEY(1), { amountCents: 4_000, reason: 'other' });
    assert.equal(result.refund.status, 'succeeded');
    assert.equal((await moved.snapshot()).refundedCents, 4_000);

    const notMoved = await setup();
    notMoved.gateway.nextRefund = 'unreachable';
    await assert.rejects(notMoved.refund.execute(TENANT, ACTOR, notMoved.order.id, KEY(1), { reason: 'other' }), GatewayError);
    assert.equal((await notMoved.snapshot()).refundedCents, 0);
    assert.equal(notMoved.refunds.rows[0]!.status, 'failed');
  });

  it('when the gateway cannot even be read back the refund stays pending, reserving its amount, until the webhook settles it', async () => {
    const ctx = await setup();
    ctx.gateway.nextRefund = 'unreachable_but_applied';
    const original = ctx.gateway.getOrder.bind(ctx.gateway);
    let reads = 0;
    ctx.gateway.getOrder = () => {
      reads += 1;
      if (reads >= 2) ctx.gateway.getOrderFails = true; // the first read picks the charge, the verification fails
      return original();
    };
    const result = await ctx.refund.execute(TENANT, ACTOR, ctx.order.id, KEY(1), { amountCents: 6_000, reason: 'other' });
    assert.equal(result.refund.status, 'pending');
    assert.equal((await ctx.snapshot()).refundedCents, 0);
    assert.equal(ctx.notifier.notices.length, 0);
    await assert.rejects(ctx.refund.execute(TENANT, ACTOR, ctx.order.id, KEY(2), { amountCents: 4_001, reason: 'other' }), /still refundable/, 'the pending amount is reserved');

    ctx.gateway.getOrderFails = false;
    ctx.gateway.getOrder = original;
    const settled = await ctx.reconciler.reconcile((await ctx.snapshot()), await ctx.gateway.getOrder());
    assert.deepEqual(settled.map((row) => [row.id, row.status]), [[result.refund.id, 'succeeded']]);
    assert.equal((await ctx.snapshot()).refundedCents, 6_000);
    assert.equal(ctx.paymentStatus(), 'partially_refunded');
  });

  it('keeps asynchronous (pix) refunds pending until the webhook confirms them, exactly once', async () => {
    const ctx = await setup({ method: 'pix' });
    ctx.gateway.nextRefund = 'pending';
    const result = await ctx.refund.execute(TENANT, ACTOR, ctx.order.id, KEY(1), { amountCents: 3_000, reason: 'customer_request' });
    assert.equal(result.refund.status, 'pending');
    assert.equal((await ctx.snapshot()).refundedCents, 0);
    assert.equal(ctx.paymentStatus(), 'paid');

    ctx.gateway.providerOrder!.charges[0]!.canceledAmountCents = 3_000;
    const providerOrder = await ctx.gateway.getOrder();
    const first = await ctx.reconciler.reconcile(await ctx.snapshot(), providerOrder);
    assert.equal(first.length, 1);
    assert.equal((await ctx.snapshot()).refundedCents, 3_000);
    const replay = await ctx.reconciler.reconcile(await ctx.snapshot(), providerOrder);
    assert.equal(replay.length, 0, 'a replayed webhook changes nothing');
    assert.equal((await ctx.snapshot()).refundedCents, 3_000);
  });

  it('records money returned directly at the gateway as an external refund, never above the order total', async () => {
    const ctx = await setup();
    ctx.gateway.providerOrder!.charges[0]!.canceledAmountCents = 4_000;
    const [external] = await ctx.reconciler.reconcile(await ctx.snapshot(), await ctx.gateway.getOrder());
    assert.deepEqual([external!.source, external!.status, external!.amountCents, external!.reason], ['external', 'succeeded', 4_000, 'other']);
    assert.equal(ctx.paymentStatus(), 'partially_refunded');

    ctx.gateway.providerOrder!.charges[0]!.canceledAmountCents = ctx.total + 5_000;
    await ctx.reconciler.reconcile(await ctx.snapshot(), await ctx.gateway.getOrder());
    assert.equal((await ctx.snapshot()).refundedCents, ctx.total);
    assert.equal(ctx.paymentStatus(), 'refunded');
  });

  it('does not count a manual refund as money returned at the gateway when reconciling', async () => {
    const ctx = await setup();
    await ctx.refund.execute(TENANT, ACTOR, ctx.order.id, KEY(1), { amountCents: 2_000, reason: 'other', manual: true });
    ctx.gateway.providerOrder!.charges[0]!.canceledAmountCents = 3_000;
    await ctx.reconciler.reconcile(await ctx.snapshot(), await ctx.gateway.getOrder());
    assert.equal((await ctx.snapshot()).refundedCents, 5_000, '2000 by hand + 3000 seen at the gateway');
  });
});

describe('ListOrderRefunds', () => {
  it('lists newest first and 404s for unknown orders', async () => {
    const ctx = await setup();
    await ctx.refund.execute(TENANT, ACTOR, ctx.order.id, KEY(1), { amountCents: 100, reason: 'other' });
    await ctx.refund.execute(TENANT, ACTOR, ctx.order.id, KEY(2), { amountCents: 200, reason: 'other' });
    const list = new ListOrderRefunds(passThroughRunner, ctx.orders, ctx.refunds);
    assert.deepEqual((await list.execute(TENANT, ctx.order.id)).map((row) => row.amountCents), [200, 100]);
    await assert.rejects(list.execute(TENANT, randomUUID()), NotFoundError);
  });
});
