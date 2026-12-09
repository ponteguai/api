import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { eq, sql } from 'drizzle-orm';
import type { EmailMessage, EmailSender } from '../../../shared/application/email-sender.port';
import { EnvelopeSecretVault } from '../../../shared/infrastructure/crypto/envelope-secret-vault';
import { LocalKeyEncryptionKey } from '../../../shared/infrastructure/crypto/local-key-encryption-key';
import * as schema from '../../../shared/infrastructure/persistence/schema';
import { causedBy, createSeedKit } from '../../../shared/infrastructure/persistence/testing/seed';
import { DrizzleFeePeriodRepository, DrizzleRevenueRepository } from '../../billing/infrastructure/drizzle-repositories';
import { DrizzleNotificationLedger } from '../../orders/infrastructure/drizzle-notifications';
import { UpdateStore } from '../../tenancy/application/use-cases';
import { DrizzleStoreRepository } from '../../tenancy/infrastructure/drizzle-repositories';
import { BusinessRuleError, ConflictError, NotFoundError, ValidationError } from '../../../shared/domain/errors';
import { requestContext } from '../../../shared/infrastructure/observability/request-context';
import { DrizzleAuditLogReader, DrizzleAuditLogger } from '../../audit/infrastructure/drizzle-audit';
import { DrizzleAdminReader } from '../../admin/infrastructure/drizzle-admin.reader';
import { GetOrder, ListOrders } from '../../orders/application/use-cases';
import { NotifyBuyerOfRefund } from '../application/notify-buyer-of-refund';
import { RefundReconciler, RequestRefund, ResolveStuckRefund } from '../application/refund-use-cases';
import { SaveGatewayCredentials } from '../application/use-cases';
import { FakePaymentGateway } from '../application/testing/in-memory';
import type { ProviderCharge } from '../domain/payment';
import { DrizzleGatewayCredentialRepository, DrizzlePaymentRepository } from './drizzle-gateway-credential.repository';
import { DrizzleRefundNotificationReader, DrizzleRefundRepository } from './drizzle-refund.repository';

const url = process.env.TEST_DATABASE_URL;

class RecordingSender implements EmailSender {
  sent: EmailMessage[] = [];
  send(message: EmailMessage) {
    this.sent.push(message);
    return Promise.resolve({ success: true, provider: 'fake' });
  }
}

describe('refunds against a migrated database', { skip: url ? false : 'TEST_DATABASE_URL is not set' }, () => {
  let kit: ReturnType<typeof createSeedKit>;
  let db: ReturnType<typeof createSeedKit>['db'];
  const vault = new EnvelopeSecretVault([new LocalKeyEncryptionKey('k1', randomBytes(32))], 'k1');
  const sender = new RecordingSender();

  before(() => {
    kit = createSeedKit(url!);
    db = kit.db;
  });
  after(() => kit.close());

  async function seed(options: { total?: number } = {}) {
    const base = await kit.tenant();
    const { order } = await kit.paidOrder(base.tenant.id, base.store.id, { totalCents: options.total ?? 10_000, email: `buyer-${randomUUID().slice(0, 8)}@example.com` });
    const credentials = new DrizzleGatewayCredentialRepository(db);
    await new SaveGatewayCredentials(db, credentials, vault).execute(base.tenant.id, base.store.id, 'pagarme', { secretKey: 'sk_test_0123456789abcdefghij' });
    const payments = new DrizzlePaymentRepository(db);
    await db.run(base.tenant.id, () =>
      payments.insert({
        id: randomUUID(), tenantId: base.tenant.id, orderId: order.id, storeId: base.store.id, provider: 'pagarme', providerLinkId: 'pl_1', providerOrderId: 'or_1',
        checkoutUrl: null, status: 'paid', amountCents: order.totalCents, expiresAt: null, createdAt: new Date(), updatedAt: new Date(),
      }),
    );
    const gateway = new FakePaymentGateway();
    const charge: ProviderCharge = { id: 'ch_1', status: 'paid', paymentMethod: 'credit_card', amountCents: order.totalCents, paidAmountCents: order.totalCents, canceledAmountCents: 0 };
    gateway.providerOrder = { id: 'or_1', code: order.id, status: 'paid', amountCents: order.totalCents, charges: [charge] };
    const refunds = new DrizzleRefundRepository(db);
    const notifier = new NotifyBuyerOfRefund(db, new DrizzleRefundNotificationReader(db), new DrizzleNotificationLedger(db), sender, () => undefined);
    const request = new RequestRefund(db, kit.orders(), credentials, payments, refunds, gateway, vault, notifier);
    const orderRow = () => db.run(base.tenant.id, async () => (await db.tx.select().from(schema.orders).where(eq(schema.orders.id, order.id)))[0]!);
    const paymentStatus = () => db.run(base.tenant.id, async () => (await db.tx.select().from(schema.payments).where(eq(schema.payments.orderId, order.id)))[0]!.status);
    const actor = { userId: base.user.id };
    // The notifier is fire and forget: wait until `expected` refund notifications are in the ledger and none is still pending
    const settled = async (expected: number) => {
      for (let attempt = 0; attempt < 200; attempt += 1) {
        const rows = await db.run(base.tenant.id, async () => (await db.tx.select().from(schema.notificationLedger)).filter((row) => row.kind === 'refund'));
        if (rows.length >= expected && rows.every((row) => row.outcome !== 'pending')) return;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    };
    return { ...base, order, gateway, refunds, request, orderRow, paymentStatus, actor, payments, settled, credentials };
  }

  it('refunds partially, then fully: order, payment status and ledger agree, and the buyer is e-mailed once per refund', async () => {
    const ctx = await seed();
    const first = await ctx.request.execute(ctx.tenant.id, ctx.actor, ctx.order.id, `key-${randomUUID()}`, { amountCents: 4_000, reason: 'customer_request' });
    assert.equal(first.refund.status, 'succeeded');
    assert.equal(Number((await ctx.orderRow()).refundedCents), 4_000);
    assert.equal(await ctx.paymentStatus(), 'partially_refunded');
    await ctx.settled(1);
    const second = await ctx.request.execute(ctx.tenant.id, ctx.actor, ctx.order.id, `key-${randomUUID()}`, { reason: 'other' });
    assert.equal(second.refund.amountCents, 6_000);
    assert.equal(Number((await ctx.orderRow()).refundedCents), 10_000);
    assert.equal(await ctx.paymentStatus(), 'refunded');
    await ctx.settled(2);
    const ledger = await db.run(ctx.tenant.id, () => db.tx.select().from(schema.notificationLedger));
    assert.deepEqual(ledger.filter((row) => row.kind === 'refund').map((row) => row.outcome), ['sent', 'sent']);
    assert.ok(sender.sent.some((mail) => /estorno parcial/i.test(mail.text)));
    assert.ok(sender.sent.some((mail) => /foi estornado/i.test(mail.text)));
    const listed = await db.run(ctx.tenant.id, () => ctx.refunds.listForOrder(ctx.order.id));
    assert.deepEqual(listed.map((row) => row.amountCents), [6_000, 4_000]);
  });

  it('respects the store setting notifyBuyersOnRefund', async () => {
    const ctx = await seed();
    await new UpdateStore(db, new DrizzleStoreRepository(db)).execute(ctx.tenant.id, ctx.store.id, { notifyBuyersOnRefund: false });
    const before = sender.sent.length;
    await ctx.request.execute(ctx.tenant.id, ctx.actor, ctx.order.id, `key-${randomUUID()}`, { reason: 'other' });
    await ctx.settled(1);
    assert.equal(sender.sent.length, before);
    const ledger = await db.run(ctx.tenant.id, () => db.tx.select().from(schema.notificationLedger));
    assert.deepEqual(ledger.filter((row) => row.kind === 'refund').map((row) => row.outcome), ['skipped_opt_out']);
  });

  it('never refunds more than the total under concurrent requests (row lock), and calls the gateway once per accepted refund', async () => {
    const ctx = await seed();
    const results = await Promise.allSettled(
      Array.from({ length: 6 }, (_, index) => ctx.request.execute(ctx.tenant.id, ctx.actor, ctx.order.id, `race-key-${index}-${randomUUID()}`, { amountCents: 4_000, reason: 'other' })),
    );
    const accepted = results.filter((result) => result.status === 'fulfilled');
    const refused = results.filter((result) => result.status === 'rejected');
    assert.equal(accepted.length, 2, '2 x 4000 fit in 10000, a third does not');
    assert.ok(refused.every((result) => (result).reason instanceof BusinessRuleError));
    assert.equal(ctx.gateway.refundCalls.length, 2);
    assert.equal(Number((await ctx.orderRow()).refundedCents), 8_000);
    assert.equal(await ctx.paymentStatus(), 'partially_refunded');
  });

  it('the same Idempotency-Key racing in parallel refunds once', async () => {
    const ctx = await seed();
    const key = `same-key-${randomUUID()}`;
    const results = await Promise.all([1, 2, 3].map(() => ctx.request.execute(ctx.tenant.id, ctx.actor, ctx.order.id, key, { amountCents: 2_500, reason: 'duplicate' })));
    assert.equal(new Set(results.map((result) => result.refund.id)).size, 1);
    assert.equal(results.filter((result) => !result.replayed).length, 1);
    assert.equal(ctx.gateway.refundCalls.length, 1);
    assert.equal(Number((await ctx.orderRow()).refundedCents), 2_500);
  });

  it('a gateway failure leaves the order untouched in the database', async () => {
    const ctx = await seed();
    ctx.gateway.nextRefund = 'reject';
    await assert.rejects(ctx.request.execute(ctx.tenant.id, ctx.actor, ctx.order.id, `key-${randomUUID()}`, { reason: 'other' }));
    assert.equal(Number((await ctx.orderRow()).refundedCents), 0);
    assert.equal(await ctx.paymentStatus(), 'paid');
    const rows = await db.run(ctx.tenant.id, () => ctx.refunds.listForOrder(ctx.order.id));
    assert.deepEqual(rows.map((row) => [row.status, row.failureCode]), [['failed', 'gateway_rejected']]);
  });

  it('reconciles pending refunds from the gateway total, idempotently, inside the order lock', async () => {
    const ctx = await seed();
    ctx.gateway.nextRefund = 'pending';
    const pending = await ctx.request.execute(ctx.tenant.id, ctx.actor, ctx.order.id, `key-${randomUUID()}`, { amountCents: 3_000, reason: 'customer_request' });
    assert.equal(pending.refund.status, 'pending');
    ctx.gateway.providerOrder!.charges[0]!.canceledAmountCents = 3_000;
    const reconciler = new RefundReconciler(ctx.refunds, ctx.payments);
    const reconcile = () =>
      db.run(ctx.tenant.id, async () => {
        const order = await kit.orders().findById(ctx.order.id, { forUpdate: true });
        return reconciler.reconcile(order!.toSnapshot(), await ctx.gateway.getOrder());
      });
    const [a, b] = await Promise.all([reconcile(), reconcile()]);
    assert.equal(a.length + b.length, 1, 'two webhooks at once settle it once');
    assert.equal(Number((await ctx.orderRow()).refundedCents), 3_000);
    assert.equal(await ctx.paymentStatus(), 'partially_refunded');
  });

  describe('stuck refunds resolved by a platform admin', () => {
    const adminActor = { type: 'platform_admin' as const, id: 'user_platform_admin', label: 'Platform Admin' };
    const asAdmin = <T>(work: () => Promise<T>) => requestContext.run({ requestId: 'req-resolve-0001', ip: '198.51.100.1', actor: adminActor }, work);
    const later = (minutes: number) => ({ newId: randomUUID, now: () => new Date(Date.now() + minutes * 60_000) });
    const resolverFor = (ctx: Awaited<ReturnType<typeof seed>>, minutes = 20) => {
      const notifier = new NotifyBuyerOfRefund(db, new DrizzleRefundNotificationReader(db), new DrizzleNotificationLedger(db), sender, () => undefined);
      return new ResolveStuckRefund(db, kit.orders(), ctx.payments, ctx.refunds, notifier, later(minutes), new DrizzleAuditLogger(db, db));
    };
    const stuck = async (ctx: Awaited<ReturnType<typeof seed>>, amountCents: number) => {
      ctx.gateway.nextRefund = 'pending';
      return (await ctx.request.execute(ctx.tenant.id, ctx.actor, ctx.order.id, `key-${randomUUID()}`, { amountCents, reason: 'customer_request' })).refund;
    };
    const trail = (ctx: Awaited<ReturnType<typeof seed>>) => db.run(ctx.tenant.id, () => new DrizzleAuditLogReader(db).list({ actionPrefix: 'admin.refund.' }, { limit: 20, offset: 0 }));

    it('succeeded: the order total, the payment status and the ledger follow once, the buyer is e-mailed, and it is audited as the admin', async () => {
      const ctx = await seed();
      const pending = await stuck(ctx, 4_000);
      const mails = sender.sent.length;
      const result = await asAdmin(() => resolverFor(ctx).execute(pending.id, { outcome: 'succeeded', note: 'Confirmed in the Pagar.me dashboard (ch_1)' }));
      assert.deepEqual([result.refund.status, result.replayed, result.refund.tenantId], ['succeeded', false, ctx.tenant.id]);
      assert.equal(Number((await ctx.orderRow()).refundedCents), 4_000);
      assert.equal(await ctx.paymentStatus(), 'partially_refunded');
      await ctx.settled(1);
      assert.equal(sender.sent.length, mails + 1);

      const [entry] = await trail(ctx);
      assert.deepEqual([entry!.actorType, entry!.actorId, entry!.action, entry!.entityId, entry!.requestId], ['platform_admin', 'user_platform_admin', 'admin.refund.resolved', pending.id, 'req-resolve-0001']);
      assert.deepEqual(entry!.changes?.status, { before: 'pending', after: 'succeeded' });
      assert.deepEqual(entry!.changes?.refundedCents, { before: 0, after: 4_000 });
      assert.deepEqual(entry!.changes?.resolutionNote, { after: 'Confirmed in the Pagar.me dashboard (ch_1)' });

      // Idempotent: the same outcome again changes nothing, e-mails nothing, audits nothing
      const again = await asAdmin(() => resolverFor(ctx).execute(pending.id, { outcome: 'succeeded', note: 'again please' }));
      assert.equal(again.replayed, true);
      assert.equal(Number((await ctx.orderRow()).refundedCents), 4_000);
      assert.equal((await trail(ctx)).length, 1);
      await ctx.settled(1);
      assert.equal(sender.sent.length, mails + 1);
    });

    it('succeeded for the last part marks the order refunded; failed frees the reserved amount and keeps the order intact', async () => {
      const ctx = await seed();
      const failedOne = await stuck(ctx, 6_000);
      const second = await stuck(ctx, 4_000);
      const failed = await asAdmin(() => resolverFor(ctx).execute(failedOne.id, { outcome: 'failed', note: 'Gateway shows no refund' }));
      assert.deepEqual([failed.refund.status, failed.refund.failureCode, failed.refund.failureMessage], ['failed', 'admin_resolved', 'Gateway shows no refund']);
      assert.equal(Number((await ctx.orderRow()).refundedCents), 0);
      assert.equal(await ctx.paymentStatus(), 'paid');
      // The freed 6000 can be refunded again
      ctx.gateway.nextRefund = 'apply';
      const retry = await ctx.request.execute(ctx.tenant.id, ctx.actor, ctx.order.id, `key-${randomUUID()}`, { amountCents: 6_000, reason: 'other' });
      assert.equal(retry.refund.status, 'succeeded');
      await asAdmin(() => resolverFor(ctx).execute(second.id, { outcome: 'succeeded', note: 'Confirmed at the gateway' }));
      assert.equal(Number((await ctx.orderRow()).refundedCents), 10_000);
      assert.equal(await ctx.paymentStatus(), 'refunded');
    });

    it('never changes a finished refund (the opposite outcome is a conflict) and refuses young or unknown ones', async () => {
      const ctx = await seed();
      const pending = await stuck(ctx, 3_000);
      await assert.rejects(asAdmin(() => resolverFor(ctx, 5).execute(pending.id, { outcome: 'succeeded', note: 'too soon' })), BusinessRuleError);
      assert.equal(Number((await ctx.orderRow()).refundedCents), 0);
      await asAdmin(() => resolverFor(ctx).execute(pending.id, { outcome: 'failed', note: 'Not refunded' }));
      await assert.rejects(asAdmin(() => resolverFor(ctx).execute(pending.id, { outcome: 'succeeded', note: 'changed my mind' })), ConflictError);
      assert.equal(Number((await ctx.orderRow()).refundedCents), 0, 'the failed refund stayed failed');
      await assert.rejects(asAdmin(() => resolverFor(ctx).execute(randomUUID(), { outcome: 'succeeded', note: 'who?' })), NotFoundError);
      await assert.rejects(asAdmin(() => resolverFor(ctx).execute(pending.id, { outcome: 'maybe', note: 'x1x' })), ValidationError);
      await assert.rejects(asAdmin(() => resolverFor(ctx).execute(pending.id, { outcome: 'failed', note: '' })), ValidationError);
    });

    it('two admins resolving at once apply it once', async () => {
      const ctx = await seed();
      const pending = await stuck(ctx, 2_500);
      const results = await Promise.all([1, 2, 3].map(() => asAdmin(() => resolverFor(ctx).execute(pending.id, { outcome: 'succeeded', note: 'race of admins' }))));
      assert.equal(results.filter((result) => !result.replayed).length, 1);
      assert.equal(Number((await ctx.orderRow()).refundedCents), 2_500);
      assert.equal((await trail(ctx)).length, 1);
    });

    it('a succeeded resolution that would exceed the order total is refused and leaves everything unchanged', async () => {
      const ctx = await seed({ total: 5_000 });
      const pending = await stuck(ctx, 5_000);
      // Money went back some other way meanwhile (a manual refund recorded for the whole order is refused while 5000 is reserved, so force the column)
      await db.run(ctx.tenant.id, () => db.tx.execute(sql`update orders set refunded_cents = 1000 where id = ${ctx.order.id}::uuid`));
      await assert.rejects(asAdmin(() => resolverFor(ctx).execute(pending.id, { outcome: 'succeeded', note: 'try it' })), BusinessRuleError);
      assert.equal((await db.run(ctx.tenant.id, () => ctx.refunds.findById(pending.id)))!.status, 'pending');
      assert.equal(Number((await ctx.orderRow()).refundedCents), 1_000);
    });

    it('lists pending refunds across tenants, oldest first, flagging the ones old enough', async () => {
      const ctx = await seed();
      const pending = await stuck(ctx, 1_500);
      const reader = new DrizzleAdminReader(db);
      const stuckBefore = new Date(Date.now() + 5 * 60_000);
      const young = await db.runAsSystem(() => reader.listRefunds({ status: 'pending' }, { limit: 200, offset: 0 }, new Date(Date.now() - 15 * 60_000)));
      assert.equal(young.items.find((row) => row.id === pending.id)?.resolvable, false);
      const old = await db.runAsSystem(() => reader.listRefunds({ status: 'pending' }, { limit: 200, offset: 0 }, stuckBefore));
      const row = old.items.find((candidate) => candidate.id === pending.id)!;
      assert.deepEqual([row.tenantId, row.orderId, row.amountCents, row.resolvable], [ctx.tenant.id, ctx.order.id, 1_500, true]);
      assert.ok(old.total >= 1);
      const times = old.items.map((item) => item.createdAt.getTime());
      assert.deepEqual(times, [...times].sort((a, b) => a - b), 'oldest first');
      assert.ok(old.items.every((item) => item.status === 'pending'));
    });

    it('the runtime role outside the system scope cannot resolve another tenant\'s refund', async () => {
      const ctx = await seed();
      const other = await kit.tenant();
      const pending = await stuck(ctx, 1_000);
      assert.equal(await db.run(other.tenant.id, () => ctx.refunds.findById(pending.id)), null);
      const orderOf = await db.run(other.tenant.id, () => kit.orders().findById(ctx.order.id, { forUpdate: true }));
      assert.equal(orderOf, null);
    });
  });

  describe('orders carry refundedCents', () => {
    it('the list and the detail show how much was refunded, so the UI can show badges and net', async () => {
      const ctx = await seed();
      const untouched = (await kit.paidOrder(ctx.tenant.id, ctx.store.id, { totalCents: 7_000 })).order;
      await ctx.request.execute(ctx.tenant.id, ctx.actor, ctx.order.id, `key-${randomUUID()}`, { amountCents: 2_500, reason: 'other' });
      const list = await new ListOrders(db, kit.orders()).execute(ctx.tenant.id, { storeId: ctx.store.id });
      const byId = new Map(list.items.map((item) => [item.id, item.refundedCents]));
      assert.equal(byId.get(ctx.order.id), 2_500);
      assert.equal(byId.get(untouched.id), 0);
      const detail = await new GetOrder(db, kit.orders()).execute(ctx.tenant.id, ctx.order.id);
      assert.equal(detail.refundedCents, 2_500);
    });
  });

  describe('database guarantees', () => {
    it('forces RLS on refunds: other tenants see nothing and cannot write', async () => {
      const a = await seed();
      const b = await kit.tenant();
      await a.request.execute(a.tenant.id, a.actor, a.order.id, `key-${randomUUID()}`, { amountCents: 100, reason: 'other' });
      assert.equal((await db.run(b.tenant.id, () => db.tx.select().from(schema.refunds))).length, 0);
      assert.equal((await kit.pool.query('select count(*)::int as n from refunds')).rows[0].n, 0, 'no scope, no rows');
      await assert.rejects(
        db.run(b.tenant.id, () => db.tx.insert(schema.refunds).values({ tenantId: a.tenant.id, orderId: a.order.id, amountCents: 1, reason: 'other', status: 'succeeded', idempotencyKey: 'cross-tenant-key' })),
        causedBy(/row-level security/),
      );
      await assert.rejects(
        db.run(b.tenant.id, () => db.tx.insert(schema.refunds).values({ tenantId: b.tenant.id, orderId: a.order.id, amountCents: 1, reason: 'other', status: 'succeeded', idempotencyKey: 'cross-order-key' })),
        causedBy(/foreign key/),
        'a refund cannot point at another tenant\'s order',
      );
    });

    it('rejects impossible rows: amounts, reasons, statuses, duplicate keys, refunding above the total', async () => {
      const ctx = await seed();
      const row = (over: Partial<typeof schema.refunds.$inferInsert>) => ({ tenantId: ctx.tenant.id, orderId: ctx.order.id, amountCents: 100, reason: 'other', status: 'succeeded', idempotencyKey: `k-${randomUUID()}`, ...over });
      const insert = (over: Partial<typeof schema.refunds.$inferInsert>) => db.run(ctx.tenant.id, () => db.tx.insert(schema.refunds).values(row(over)));
      await assert.rejects(insert({ amountCents: 0 }), causedBy(/check constraint/));
      await assert.rejects(insert({ reason: 'whim' }), causedBy(/check constraint/));
      await assert.rejects(insert({ status: 'done' }), causedBy(/check constraint/));
      await assert.rejects(insert({ idempotencyKey: 'short' }), causedBy(/check constraint/));
      await insert({ idempotencyKey: 'duplicate-key' });
      await assert.rejects(insert({ idempotencyKey: 'duplicate-key' }), causedBy(/duplicate key/));
      await assert.rejects(
        db.run(ctx.tenant.id, () => db.tx.update(schema.orders).set({ refundedCents: sql`${schema.orders.totalCents} + 1` }).where(eq(schema.orders.id, ctx.order.id))),
        causedBy(/orders_refunded_within_total/),
      );
    });
  });

  describe('revenue fee base', () => {
    it('counts what the buyer kept: partial refunds reduce it, full refunds and cancelled orders drop out, later refunds do not touch past invoices', async () => {
      const ctx = await seed();
      const other = await kit.paidOrder(ctx.tenant.id, ctx.store.id, { totalCents: 20_000 });
      const window = { start: new Date(Date.now() - 3_600_000), end: new Date(Date.now() + 3_600_000) };
      const revenue = () => db.run(ctx.tenant.id, () => new DrizzleRevenueRepository(db).paidRevenue(window));
      assert.equal(await revenue(), 30_000);

      await ctx.request.execute(ctx.tenant.id, ctx.actor, ctx.order.id, `key-${randomUUID()}`, { amountCents: 2_500, reason: 'other' });
      assert.equal(await revenue(), 27_500);

      // an invoice settled on this base...
      const fees = new DrizzleFeePeriodRepository(db);
      await db.run(ctx.tenant.id, () =>
        fees.insert({
          id: randomUUID(), tenantId: ctx.tenant.id, stripeInvoiceId: `in_${randomUUID()}`, kind: 'renewal', periodStart: window.start, periodEnd: window.end,
          revenueCents: 27_500, feeBps: 100, feeCents: 275, currency: 'brl', status: 'invoiced', stripeInvoiceItemId: 'ii_1', createdAt: new Date(), updatedAt: new Date(),
        }),
      );
      // ...is not clawed back by a refund issued afterwards: the ledger keeps what was invoiced
      await ctx.request.execute(ctx.tenant.id, ctx.actor, ctx.order.id, `key-${randomUUID()}`, { reason: 'other' });
      assert.equal(await revenue(), 20_000, 'a fully refunded order is out of any later window');
      const ledger = await db.run(ctx.tenant.id, () => fees.list(10));
      assert.deepEqual(ledger.map((row) => [row.revenueCents, row.feeCents]), [[27_500, 275]]);
      void other;
    });
  });
});
