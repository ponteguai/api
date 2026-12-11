import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { eq } from 'drizzle-orm';
import type { SecretVault } from '../../../shared/application/secret-vault.port';
import { ValidationError } from '../../../shared/domain/errors';
import { EnvelopeSecretVault } from '../../../shared/infrastructure/crypto/envelope-secret-vault';
import { LocalKeyEncryptionKey } from '../../../shared/infrastructure/crypto/local-key-encryption-key';
import * as schema from '../../../shared/infrastructure/persistence/schema';
import { createSeedKit } from '../../../shared/infrastructure/persistence/testing/seed';
import { backfillCredentialMode } from '../../../cli/backfill-credential-mode';
import { planFixture } from '../../billing/infrastructure/testing/in-memory-plans';
import { DrizzleAdminReader } from '../../admin/infrastructure/drizzle-admin.reader';
import { CreateProduct } from '../../catalog/application/use-cases';
import { DrizzleProductRepository } from '../../catalog/infrastructure/drizzle-product.repository';
import { DrizzleCustomerRepository } from '../../customers/infrastructure/drizzle-customer.repository';
import { DrizzleSummaryReader } from '../../dashboard/infrastructure/drizzle-summary.reader';
import { DrizzleRevenueRepository } from '../../billing/infrastructure/drizzle-repositories';
import { DrizzleStorefrontDirectory } from '../../domains/infrastructure/drizzle-domain.repositories';
import { CreateOrder, GetOrder, ListOrders, MarkOrderPaid } from '../../orders/application/use-cases';
import { DrizzleShipmentNotificationReader } from '../../orders/infrastructure/drizzle-notifications';
import { DrizzleOrderingCatalog } from '../../orders/infrastructure/drizzle-order.repository';
import type { CheckoutNotifier } from '../../storefront/application/ports';
import { GetPublicOrder, GetPublicStore, OrderAccess, PublishStoreProduct, StoreLocator, StorefrontCheckout } from '../../storefront/application/use-cases';
import { DrizzleOrderAccessRepository, DrizzleStoreCatalogRepository } from '../../storefront/infrastructure/drizzle-storefront.repositories';
import { GetStore, ListStores } from '../../tenancy/application/use-cases';
import { DrizzleStoreRepository } from '../../tenancy/infrastructure/drizzle-repositories';
import { DrizzleShipmentEventRepository } from '../../orders/infrastructure/drizzle-shipment-events';
import { CreatePaymentLink } from '../application/payment-use-cases';
import type { PaymentGateway } from '../application/ports';
import { GetGatewayCredentialStatus, SaveGatewayCredentials, secretPurpose } from '../application/use-cases';
import { DrizzleGatewayCredentialRepository, DrizzlePaymentRepository } from './drizzle-gateway-credential.repository';
import { DrizzleRefundNotificationReader } from './drizzle-refund.repository';

const url = process.env.TEST_DATABASE_URL;

const gateway: PaymentGateway = {
  createPaymentLink: () => Promise.resolve({ providerLinkId: 'pl_1', url: 'https://checkout.test/1' }),
  getOrder: () => Promise.reject(new Error('not used')),
  refundCharge: () => Promise.reject(new Error('not used')),
};

describe('store test mode against a migrated database', { skip: url ? false : 'TEST_DATABASE_URL is not set' }, () => {
  let kit: ReturnType<typeof createSeedKit>;
  let db: ReturnType<typeof createSeedKit>['db'];
  const vault = new EnvelopeSecretVault([new LocalKeyEncryptionKey('k1', randomBytes(32))], 'k1');
  const TEST_KEY = 'sk_test_0123456789abcdefghij';
  const LIVE_KEY = 'sk_live_0123456789abcdefghij';
  const buyer = { name: 'Maria Compradora', phone: '+55 45 99999-1111', email: 'maria@example.com' };

  before(() => {
    kit = createSeedKit(url!);
    db = kit.db;
  });
  after(() => kit.close());

  const credentialsRepo = () => new DrizzleGatewayCredentialRepository(db);
  const saveKey = (tenantId: string, storeId: string, secretKey: string) => new SaveGatewayCredentials(db, credentialsRepo(), vault).execute(tenantId, storeId, 'pagarme', { secretKey });

  async function setup() {
    const base = await kit.tenant('Test Mode Co');
    const catalog = new DrizzleStoreCatalogRepository(db);
    const product = await new CreateProduct(db, new DrizzleProductRepository(db)).execute(base.tenant.id, { sku: `P-${randomUUID().slice(0, 6)}`, name: 'Capinha', retailPriceCents: 10_000 });
    await new PublishStoreProduct(db, catalog).execute(base.tenant.id, base.store.id, product.id, { position: 1 });
    const placed: Parameters<CheckoutNotifier['orderPlaced']>[0][] = [];
    const notifier: CheckoutNotifier = { orderPlaced: (info) => (placed.push(info), Promise.resolve()) };
    const access = new DrizzleOrderAccessRepository(db);
    const createLink = new CreatePaymentLink(db, kit.orders(), credentialsRepo(), new DrizzlePaymentRepository(db), gateway, vault);
    const checkout = new StorefrontCheckout(db, new StoreLocator(db, new DrizzleStorefrontDirectory(db)), catalog, new DrizzleCustomerRepository(db), kit.orders(), access, vault, createLink, undefined, notifier, credentialsRepo());
    const buy = (quantity = 1) => checkout.execute(base.store.slug, { items: [{ productId: product.id, quantity }], customer: buyer });
    const publicOrder = (token: string) => new GetPublicOrder(db, new OrderAccess(db, access), kit.orders(), new DrizzleStoreRepository(db), new DrizzlePaymentRepository(db), new DrizzleShipmentEventRepository(db)).execute(token);
    const profile = () => new GetPublicStore(db, new DrizzleStorefrontDirectory(db)).execute(base.store.slug);
    const storeView = () => new GetStore(db, new DrizzleStoreRepository(db)).execute(base.tenant.id, base.store.id);
    const orderIsTest = async (orderRef: string) => {
      const page = await new ListOrders(db, kit.orders()).execute(base.tenant.id, { q: orderRef });
      return page.items.map((order) => order.isTest);
    };
    return { ...base, product, buy, publicOrder, profile, storeView, orderIsTest, placed };
  }

  it('follows the key: a sandbox key puts the store in test mode (dashboard, public profile), new orders are flagged from the CURRENT mode and history is never rewritten', async () => {
    const ctx = await setup();
    const status = () => new GetGatewayCredentialStatus(db, credentialsRepo()).execute(ctx.tenant.id, ctx.store.id, 'pagarme');

    assert.equal((await ctx.storeView()).paymentsMode, 'none');
    assert.equal((await ctx.profile()).testMode, false);
    assert.equal((await ctx.profile()).onlinePayments, false, 'no gateway: storefronts show "Fazer pedido"');
    assert.equal((await status()).mode, null);
    const withoutCredentials = await ctx.buy();
    assert.equal(withoutCredentials.isTest, false, 'no gateway credentials: not a test order');
    assert.deepEqual(
      [withoutCredentials.onlinePayments, withoutCredentials.checkoutUrl, withoutCredentials.paymentIssue, withoutCredentials.status],
      [false, null, 'not_available', 'pending_payment'],
      'the order is placed for the store to review; no payment link is attempted',
    );
    assert.equal(ctx.placed.at(-1)!.onlinePayments, false, 'the team is told to arrange the payment');
    assert.equal((await ctx.publicOrder(withoutCredentials.token)).onlinePayments, false, 'the tracking page shows "em verificação"');

    const saved = await saveKey(ctx.tenant.id, ctx.store.id, TEST_KEY);
    assert.equal(saved.mode, 'test');
    assert.equal((await status()).mode, 'test');
    assert.equal((await ctx.storeView()).paymentsMode, 'test');
    assert.deepEqual((await new ListStores(db, new DrizzleStoreRepository(db)).execute(ctx.tenant.id)).map((store) => store.paymentsMode), ['test']);
    assert.equal((await ctx.profile()).testMode, true);
    assert.equal((await ctx.profile()).onlinePayments, true);
    assert.ok(!JSON.stringify(await status()).includes('sk_test_') && !JSON.stringify(await ctx.profile()).includes('sk_test_'));

    const testOrder = await ctx.buy();
    assert.equal(testOrder.isTest, true);
    assert.equal((await ctx.publicOrder(testOrder.token)).isTest, true, 'the buyer sees it on the tracking page');
    assert.deepEqual(await ctx.orderIsTest(testOrder.reference), [true]);
    assert.equal(ctx.placed.at(-1)!.test, true, 'the checkout notification knows it is a test order');
    assert.equal(testOrder.checkoutUrl, 'https://checkout.test/1', 'payment links keep being created (against the sandbox)');
    assert.equal(testOrder.onlinePayments, true);
    assert.equal((await ctx.publicOrder(testOrder.token)).onlinePayments, true);

    assert.equal((await saveKey(ctx.tenant.id, ctx.store.id, LIVE_KEY)).mode, 'live');
    assert.equal((await ctx.storeView()).paymentsMode, 'live');
    assert.equal((await ctx.profile()).testMode, false);
    const liveOrder = await ctx.buy();
    assert.equal(liveOrder.isTest, false);
    assert.equal(ctx.placed.at(-1)!.test, false);

    // A later key switch does not rewrite history
    assert.deepEqual(await ctx.orderIsTest(testOrder.reference), [true]);
    assert.deepEqual(await ctx.orderIsTest(liveOrder.reference), [false]);
    assert.equal((await ctx.publicOrder(testOrder.token)).isTest, true);
  });

  it('keeps a retried checkout (same Idempotency-Key) on the original order, whatever the mode is by then', async () => {
    const ctx = await setup();
    await saveKey(ctx.tenant.id, ctx.store.id, TEST_KEY);
    const key = `idem-${randomUUID()}`;
    const first = await new StorefrontCheckout(db, new StoreLocator(db, new DrizzleStorefrontDirectory(db)), new DrizzleStoreCatalogRepository(db), new DrizzleCustomerRepository(db), kit.orders(), new DrizzleOrderAccessRepository(db), vault, new CreatePaymentLink(db, kit.orders(), credentialsRepo(), new DrizzlePaymentRepository(db), gateway, vault), undefined, null, credentialsRepo())
      .execute(ctx.store.slug, { items: [{ productId: ctx.product.id, quantity: 1 }], customer: buyer, idempotencyKey: key });
    await saveKey(ctx.tenant.id, ctx.store.id, LIVE_KEY);
    const retry = await new StorefrontCheckout(db, new StoreLocator(db, new DrizzleStorefrontDirectory(db)), new DrizzleStoreCatalogRepository(db), new DrizzleCustomerRepository(db), kit.orders(), new DrizzleOrderAccessRepository(db), vault, new CreatePaymentLink(db, kit.orders(), credentialsRepo(), new DrizzlePaymentRepository(db), gateway, vault), undefined, null, credentialsRepo())
      .execute(ctx.store.slug, { items: [{ productId: ctx.product.id, quantity: 1 }], customer: buyer, idempotencyKey: key });
    assert.equal(retry.reference, first.reference);
    assert.equal(first.isTest, true);
    assert.equal(retry.isTest, true);
  });

  it('never flags orders created by staff, even in a store in test mode (manual orders are operator-asserted)', async () => {
    const ctx = await setup();
    await saveKey(ctx.tenant.id, ctx.store.id, TEST_KEY);
    const { customer: staffCustomer } = await kit.paidOrder(ctx.tenant.id, ctx.store.id);
    const order = await new CreateOrder(db, kit.orders(), new DrizzleOrderingCatalog(db)).execute(ctx.tenant.id, {
      storeId: ctx.store.id,
      customerId: staffCustomer.id,
      items: [{ description: 'Pedido do balcão', quantity: 1, unitPriceCents: 3_000 }],
    });
    assert.equal(order.isTest, false);
    const paid = await new MarkOrderPaid(db, kit.orders()).execute(ctx.tenant.id, order.id);
    assert.equal(paid.isTest, false);
    assert.equal((await new GetOrder(db, kit.orders()).execute(ctx.tenant.id, order.id)).isTest, false);
  });

  it('filters orders (all by default, exclude, only) with a total that follows the filter, and rejects other values', async () => {
    const ctx = await setup();
    const live = await ctx.buy();
    await saveKey(ctx.tenant.id, ctx.store.id, TEST_KEY);
    const testA = await ctx.buy();
    const testB = await ctx.buy();
    const list = (test?: string, extra: { limit?: number; offset?: number } = {}) => new ListOrders(db, kit.orders()).execute(ctx.tenant.id, { ...(test === undefined ? {} : { test }), ...extra });

    const all = await list();
    assert.deepEqual([all.total, all.items.length], [3, 3], 'default: nothing disappears');
    assert.equal((await list('all')).total, 3);
    const excluded = await list('exclude');
    assert.deepEqual([excluded.total, excluded.items.map((order) => order.isTest)], [1, [false]]);
    const only = await list('only');
    assert.deepEqual([only.total, only.items.every((order) => order.isTest)], [2, true]);
    assert.deepEqual(new Set(only.items.map((order) => order.id.slice(0, 8).toUpperCase())), new Set([testA.reference, testB.reference]));
    const paged = await list('only', { limit: 1, offset: 1 });
    assert.deepEqual([paged.items.length, paged.total], [1, 2], 'the total ignores paging but follows the filter');
    assert.deepEqual((await list('exclude')).items.map((order) => order.id.slice(0, 8).toUpperCase()), [live.reference]);
    await assert.rejects(list('maybe'), ValidationError);
  });

  it('keeps test orders out of revenue, the fee base and the dashboard figures (and counts them apart), including partial refunds of live ones', async () => {
    const ctx = await setup();
    const live = await ctx.buy(2); // 20_000
    await saveKey(ctx.tenant.id, ctx.store.id, TEST_KEY);
    const test = await ctx.buy(5); // 50_000
    const manual = await kit.paidOrder(ctx.tenant.id, ctx.store.id, { totalCents: 4_000 }); // staff order, live, already paid
    for (const reference of [live.reference, test.reference]) {
      const page = await new ListOrders(db, kit.orders()).execute(ctx.tenant.id, { q: reference });
      await new MarkOrderPaid(db, kit.orders()).execute(ctx.tenant.id, page.items[0]!.id);
    }
    const window = { start: new Date(Date.now() - 3_600_000), end: new Date(Date.now() + 3_600_000) };

    const feeBase = await db.run(ctx.tenant.id, () => new DrizzleRevenueRepository(db).paidRevenue(window));
    assert.equal(feeBase, 20_000 + manual.order.totalCents, 'the 50.000 test order is not in the base');

    const summary = await db.run(ctx.tenant.id, () => new DrizzleSummaryReader(db).read());
    assert.equal(summary.revenue.todayCents + summary.revenue.monthCents > 0, true);
    assert.equal(summary.revenue.monthCents, 24_000);
    assert.equal(summary.orders.byStatus.paid, 2, 'only live orders in the status counts');
    assert.equal(summary.orders.awaitingShipment, 2);
    assert.equal(summary.orders.testOrders, 1, 'test orders are reported apart');

    const free = [planFixture('free', { isDefault: true, name: 'Free', feeBps: 300, limits: { stores: 1, members: 2 } })];
    const detail = await db.runAsSystem(() => new DrizzleAdminReader(db).tenantDetail(ctx.tenant.id, free));
    assert.equal(detail!.stores[0]!.paymentsMode, 'test');
    assert.equal(detail!.stores[0]!.testOrders, 1);
    assert.equal(detail!.testOrders, 1);
    assert.equal(detail!.gmvByMonth.reduce((sum, month) => sum + month.gmvCents, 0), 24_000, 'the tenant GMV is live only');

    const overview = await db.runAsSystem(() => new DrizzleAdminReader(db).overview(free));
    assert.ok(overview.orders.testLast7d >= 1);
    assert.equal(typeof overview.gmv30dCents, 'number');

    // A refund of a live order shrinks the base; refunds follow the order and never change the flag
    const liveId = (await new ListOrders(db, kit.orders()).execute(ctx.tenant.id, { q: live.reference })).items[0]!.id;
    await db.run(ctx.tenant.id, () => db.tx.update(schema.orders).set({ refundedCents: 5_000 }).where(eq(schema.orders.id, liveId)));
    const afterRefund = await db.run(ctx.tenant.id, () => new DrizzleRevenueRepository(db).paidRevenue(window));
    assert.equal(afterRefund, feeBase - 5_000);
    const flags = await db.run(ctx.tenant.id, async () => (await db.tx.select({ isTest: schema.orders.isTest }).from(schema.orders)).map((row) => row.isTest).sort());
    assert.deepEqual(flags, [false, false, true]);
  });

  it('tells the e-mail readers an order is a test one (shipment and refund notifications), for the tenant only', async () => {
    const ctx = await setup();
    await saveKey(ctx.tenant.id, ctx.store.id, TEST_KEY);
    const test = await ctx.buy();
    const orderId = (await new ListOrders(db, kit.orders()).execute(ctx.tenant.id, { q: test.reference })).items[0]!.id;
    const live = await kit.paidOrder(ctx.tenant.id, ctx.store.id);

    assert.equal((await db.run(ctx.tenant.id, () => new DrizzleShipmentNotificationReader(db).find(orderId)))!.isTest, true);
    assert.equal((await db.run(ctx.tenant.id, () => new DrizzleRefundNotificationReader(db).find(orderId)))!.isTest, true);
    assert.equal((await db.run(ctx.tenant.id, () => new DrizzleShipmentNotificationReader(db).find(live.order.id)))!.isTest, false);
    const other = await kit.tenant('Other Co');
    assert.equal(await db.run(other.tenant.id, () => new DrizzleShipmentNotificationReader(db).find(orderId)), null, 'RLS: another tenant sees nothing');
  });

  it('isolates the mode by tenant (RLS) and constrains it in the schema', async () => {
    const a = await setup();
    const b = await kit.tenant('Spy Co');
    await saveKey(a.tenant.id, a.store.id, TEST_KEY);
    const spying = await new GetGatewayCredentialStatus(db, credentialsRepo()).execute(b.tenant.id, a.store.id, 'pagarme');
    assert.deepEqual([spying.configured, spying.mode], [false, null]);
    assert.equal((await db.run(b.tenant.id, () => new DrizzleStoreRepository(db).paymentsModes([a.store.id]))).get(a.store.id), 'none');

    await assert.rejects(
      db.run(a.tenant.id, () => db.tx.update(schema.paymentCredentials).set({ mode: 'sandbox' }).where(eq(schema.paymentCredentials.storeId, a.store.id))),
      (error: Error) => /payment_credentials_mode_check/.test(`${error.message} ${String((error.cause as Error | undefined)?.message)}`),
    );
    const { rows } = await kit.pool.query<{ indexname: string }>("select indexname from pg_indexes where tablename = 'orders' and indexname in ('orders_tenant_paid_idx', 'orders_tenant_paid_live_idx', 'orders_tenant_test_idx') order by 1");
    assert.deepEqual(rows.map((row) => row.indexname), ['orders_tenant_paid_live_idx', 'orders_tenant_test_idx']);
  });

  describe('pnpm run credentials:backfill-mode', () => {
    // Migration 0024 leaves existing credentials `live`: simulate that, then let the job look at the keys
    const forceMode = (tenantId: string, storeId: string, mode: 'test' | 'live') =>
      db.run(tenantId, () => db.tx.update(schema.paymentCredentials).set({ mode }).where(eq(schema.paymentCredentials.storeId, storeId)));
    const modeOf = (tenantId: string, storeId: string) =>
      db.run(tenantId, async () => (await db.tx.select({ mode: schema.paymentCredentials.mode }).from(schema.paymentCredentials).where(eq(schema.paymentCredentials.storeId, storeId)))[0]!.mode);

    it('marks sandbox keys as test, is idempotent, supports --dry-run, and reports unreadable rows by id only', async () => {
      const sandbox = await kit.tenant('Backfill A');
      const real = await kit.tenant('Backfill B');
      const broken = await kit.tenant('Backfill C');
      await saveKey(sandbox.tenant.id, sandbox.store.id, TEST_KEY);
      await saveKey(real.tenant.id, real.store.id, LIVE_KEY);
      await saveKey(broken.tenant.id, broken.store.id, TEST_KEY);
      await forceMode(sandbox.tenant.id, sandbox.store.id, 'live');
      await forceMode(broken.tenant.id, broken.store.id, 'live');
      await db.run(broken.tenant.id, () => db.tx.update(schema.paymentCredentials).set({ secretCiphertext: 'v1.k1.not-a-real-ciphertext' }).where(eq(schema.paymentCredentials.storeId, broken.store.id)));
      const tenantIds = [sandbox.tenant.id, real.tenant.id, broken.tenant.id];

      const dry = await backfillCredentialMode(db, vault, { batchSize: 10, dryRun: true, tenantIds });
      assert.deepEqual([dry.scanned, dry.updated, dry.unchanged, dry.failed.length, dry.conflicts], [3, 1, 1, 1, 0]);
      assert.equal(await modeOf(sandbox.tenant.id, sandbox.store.id), 'live', 'a dry run writes nothing');

      const applied = await backfillCredentialMode(db, vault, { batchSize: 1, dryRun: false, tenantIds });
      assert.deepEqual([applied.updated, applied.unchanged, applied.failed.length], [1, 1, 1]);
      assert.equal(await modeOf(sandbox.tenant.id, sandbox.store.id), 'test');
      assert.equal(await modeOf(real.tenant.id, real.store.id), 'live');
      assert.equal(await modeOf(broken.tenant.id, broken.store.id), 'live', 'unreadable rows are left alone');
      const failure = applied.failed[0]!;
      assert.ok(['undecryptable', 'key_service_unavailable'].includes(failure.reason));
      assert.ok(!JSON.stringify(applied).includes('not-a-real-ciphertext') && !JSON.stringify(applied).includes('sk_'), 'ids and counts only');

      const again = await backfillCredentialMode(db, vault, { batchSize: 10, dryRun: false, tenantIds });
      assert.deepEqual([again.updated, again.unchanged], [0, 2], 'running it again changes nothing');
    });

    it('never overwrites a credential a tenant replaced while the job was reading it (conflict)', async () => {
      const t = await kit.tenant('Backfill Race');
      await saveKey(t.tenant.id, t.store.id, TEST_KEY);
      await forceMode(t.tenant.id, t.store.id, 'live');
      const racing: SecretVault = {
        encrypt: (plaintext, context) => vault.encrypt(plaintext, context),
        // The tenant saves a live key between the job's read and its write
        decrypt: async (ciphertext, context) => {
          const plaintext = await vault.decrypt(ciphertext, context);
          await db.run(t.tenant.id, async () => {
            await db.tx.update(schema.paymentCredentials).set({ secretCiphertext: await vault.encrypt(LIVE_KEY, { tenantId: t.tenant.id, purpose: secretPurpose('pagarme', t.store.id) }) }).where(eq(schema.paymentCredentials.storeId, t.store.id));
          });
          return plaintext;
        },
      };
      const report = await backfillCredentialMode(db, racing, { batchSize: 10, dryRun: false, tenantIds: [t.tenant.id] });
      assert.deepEqual([report.updated, report.conflicts], [0, 1]);
      assert.equal(await modeOf(t.tenant.id, t.store.id), 'live');
      const next = await backfillCredentialMode(db, vault, { batchSize: 10, dryRun: false, tenantIds: [t.tenant.id] });
      assert.deepEqual([next.updated, next.unchanged], [0, 1], 'the replaced key is live: nothing to change');
    });
  });
});
