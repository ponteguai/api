import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { eq } from 'drizzle-orm';
import type { BuyerWhatsapp } from '../../../shared/application/buyer-whatsapp.port';
import type { EmailMessage, EmailSender } from '../../../shared/application/email-sender.port';
import * as schema from '../../../shared/infrastructure/persistence/schema';
import { createSeedKit } from '../../../shared/infrastructure/persistence/testing/seed';
import { CreateCustomer } from '../../customers/application/use-cases';
import { DrizzleCustomerPrivacyRepository } from '../../customers/infrastructure/drizzle-customer-privacy.repository';
import { DrizzleCustomerRepository } from '../../customers/infrastructure/drizzle-customer.repository';
import { CreateOrder } from '../../orders/application/use-cases';
import { DrizzleNotificationLedger } from '../../orders/infrastructure/drizzle-notifications';
import { DrizzleOrderingCatalog } from '../../orders/infrastructure/drizzle-order.repository';
import { UpdateStore } from '../../tenancy/application/use-cases';
import { DrizzleStoreRepository } from '../../tenancy/infrastructure/drizzle-repositories';
import { RequestOrderReviews } from '../application/request-order-reviews';
import { DrizzleOrderReviewRepository, DrizzleReviewRequestReader } from './drizzle-reviews';

const url = process.env.TEST_DATABASE_URL;
const HOUR = 60 * 60_000;
const hoursAgo = (hours: number) => new Date(Date.now() - hours * HOUR);
const KEY = Buffer.alloc(32, 3);

describe('order reviews against a migrated database', { skip: url ? false : 'TEST_DATABASE_URL is not set' }, () => {
  let kit: ReturnType<typeof createSeedKit>;
  let db: ReturnType<typeof createSeedKit>['db'];
  before(() => {
    kit = createSeedKit(url!);
    db = kit.db;
  });
  after(() => kit.close());

  async function seed(name: string) {
    const base = await kit.tenant(name);
    const emails: EmailMessage[] = [];
    const whatsapps: string[] = [];
    // Other suites share the database: only this store's messages count
    const sender: EmailSender = { send: (message) => (message.fromName === name + ' Store' && emails.push(message), Promise.resolve({ success: true, provider: 'test' })) };
    const whatsapp: BuyerWhatsapp = { send: (message) => (message.storeId === base.store.id && whatsapps.push(message.text), Promise.resolve('sent')) };
    const reader = () => new DrizzleReviewRequestReader(db, 'ponteguai.example');
    const job = () => new RequestOrderReviews(db, reader(), new DrizzleNotificationLedger(db), sender, whatsapp, KEY);
    const reviews = () => new DrizzleOrderReviewRepository(db);
    await db.run(base.tenant.id, () => db.tx.update(schema.stores).set({ name: name + ' Store' }).where(eq(schema.stores.id, base.store.id)));

    /** An order of a buyer with e-mail and phone; delivered `deliveredHoursAgo` hours ago (never delivered when null). */
    async function order(options: { deliveredHoursAgo?: number | null; test?: boolean; cancelled?: boolean } = {}) {
      const customer = await new CreateCustomer(db, new DrizzleCustomerRepository(db)).execute(base.tenant.id, { name: 'Maria Souza', email: 'maria@example.com', phone: '(45) 99999-0000' });
      const created = await new CreateOrder(db, kit.orders(), new DrizzleOrderingCatalog(db)).execute(base.tenant.id, {
        storeId: base.store.id,
        customerId: customer.id,
        items: [{ description: 'Capinha', unitPriceCents: 2550, quantity: 1 }],
      });
      await db.run(base.tenant.id, async () => {
        await db.tx
          .update(schema.orders)
          .set({ isTest: options.test ?? false, ...(options.cancelled ? { status: 'cancelled' } : {}) })
          .where(eq(schema.orders.id, created.id));
        if (options.deliveredHoursAgo !== null) {
          await db.tx.insert(schema.shipments).values({ tenantId: base.tenant.id, orderId: created.id, status: 'delivered', updatedAt: hoursAgo(options.deliveredHoursAgo ?? 30) });
        }
      });
      return { customer, order: created };
    }
    const setSwitches = (changes: { notifyBuyersReviewEmail?: boolean; notifyBuyersReviewWhatsapp?: boolean }) => new UpdateStore(db, new DrizzleStoreRepository(db)).execute(base.tenant.id, base.store.id, changes);
    const ledger = () => db.run(base.tenant.id, () => db.tx.select().from(schema.notificationLedger));
    return { ...base, emails, whatsapps, job, reviews, order, setSwitches, ledger };
  }

  it('keeps one review per order, replaces it when the buyer rates again, and summarizes and lists them', async () => {
    const ctx = await seed('Rv1');
    const { order } = await ctx.order();
    const input = { tenantId: ctx.tenant.id, storeId: ctx.store.id, orderId: order.id };
    await db.run(ctx.tenant.id, async () => {
      const first = await ctx.reviews().save({ ...input, rating: 4, comment: 'Bom' }, new Date('2026-12-20T10:00:00Z'));
      const second = await ctx.reviews().save({ ...input, rating: 5, comment: null }, new Date('2026-12-21T10:00:00Z'));
      assert.equal(second.id, first.id, 'the same row');
      assert.deepEqual([second.rating, second.comment, second.createdAt.toISOString(), second.updatedAt.toISOString()], [5, null, '2026-12-20T10:00:00.000Z', '2026-12-21T10:00:00.000Z']);
      assert.equal((await ctx.reviews().findByOrder(order.id))?.rating, 5);

      const page = await ctx.reviews().list({ storeId: ctx.store.id, limit: 10, offset: 0 });
      assert.equal(page.total, 1);
      assert.deepEqual([page.items[0]!.buyerName, page.items[0]!.reference, page.items[0]!.storeName], ['Maria Souza', order.id.slice(0, 8).toUpperCase(), 'Rv1 Store']);
      assert.equal((await ctx.reviews().list({ storeId: ctx.store.id, rating: 3, limit: 10, offset: 0 })).total, 0);
      assert.deepEqual(await ctx.reviews().summary({ storeId: ctx.store.id }), { count: 1, average: 5, distribution: { '1': 0, '2': 0, '3': 0, '4': 0, '5': 1 } });
    });
  });

  it('rejects a rating outside 1 to 5 at the database too', async () => {
    const ctx = await seed('Rv2');
    const { order } = await ctx.order();
    await assert.rejects(db.run(ctx.tenant.id, () => ctx.reviews().save({ tenantId: ctx.tenant.id, storeId: ctx.store.id, orderId: order.id, rating: 6, comment: null }, new Date())));
  });

  it('isolates tenants: one never reads another\'s reviews, and the system scope only finds which tenant an order belongs to', async () => {
    const a = await seed('Rv3a');
    const b = await seed('Rv3b');
    const { order } = await a.order();
    await db.run(a.tenant.id, () => a.reviews().save({ tenantId: a.tenant.id, storeId: a.store.id, orderId: order.id, rating: 2, comment: 'Segredo' }, new Date()));
    assert.equal((await db.run(b.tenant.id, () => b.reviews().list({ limit: 10, offset: 0 }))).total, 0);
    assert.equal(await db.run(b.tenant.id, () => b.reviews().findByOrder(order.id)), null);
    assert.equal(await db.runAsSystem(() => a.reviews().tenantOfOrder(order.id)), a.tenant.id);
    assert.equal(await db.runAsSystem(() => a.reviews().tenantOfOrder('00000000-0000-4000-8000-00000000dead')), null);
  });

  it('asks a buyer once, a day after the delivery, by e-mail (on by default) and not by WhatsApp (opt-in), with the platform address when the store has none of its own', async () => {
    const ctx = await seed('Rv4');
    await ctx.order({ deliveredHoursAgo: 30 });
    await ctx.order({ deliveredHoursAgo: 5 });
    await ctx.order({ deliveredHoursAgo: null });
    await ctx.job().runOnce();
    assert.equal(ctx.emails.length, 1, 'only the order delivered more than a day ago');
    assert.deepEqual(ctx.whatsapps, []);
    assert.match(ctx.emails[0]!.text, /https:\/\/ponteguai\.example\/[a-z0-9-]+\/avaliar\/[0-9a-f-]{36}\.\S{22}/);
    await ctx.job().runOnce();
    assert.equal(ctx.emails.length, 1, 'not twice');
    assert.deepEqual((await ctx.ledger()).map((row) => [row.kind, row.event, row.outcome]), [['review_request', 'review_request', 'sent']]);
  });

  it('uses the store\'s own address, the WhatsApp switch, and leaves nothing for stores with both off', async () => {
    const ctx = await seed('Rv5');
    await db.run(ctx.tenant.id, () => db.tx.update(schema.stores).set({ externalFrontendUrl: 'https://loja.example.com' }).where(eq(schema.stores.id, ctx.store.id)));
    await ctx.setSwitches({ notifyBuyersReviewWhatsapp: true });
    await ctx.order();
    await ctx.job().runOnce();
    assert.match(ctx.emails[0]!.text, /https:\/\/loja\.example\.com\/avaliar\//);
    assert.match(ctx.whatsapps[0]!, /https:\/\/loja\.example\.com\/avaliar\//);
    assert.deepEqual((await ctx.ledger()).map((row) => row.kind).sort(), ['review_request', 'review_request_whatsapp']);

    const off = await seed('Rv6');
    await off.setSwitches({ notifyBuyersReviewEmail: false, notifyBuyersReviewWhatsapp: false });
    await off.order();
    await off.job().runOnce();
    assert.deepEqual([off.emails.length, off.whatsapps.length, (await off.ledger()).length], [0, 0, 0]);
  });

  it('skips test orders, cancelled orders and orders that were already rated', async () => {
    const ctx = await seed('Rv7');
    await ctx.order({ test: true });
    await ctx.order({ cancelled: true });
    const rated = await ctx.order();
    await db.run(ctx.tenant.id, () => ctx.reviews().save({ tenantId: ctx.tenant.id, storeId: ctx.store.id, orderId: rated.order.id, rating: 5, comment: null }, new Date()));
    await ctx.job().runOnce();
    assert.deepEqual([ctx.emails.length, (await ctx.ledger()).length], [0, 0]);
  });

  it('sends the reminder days later when the buyer did not answer, once', async () => {
    const ctx = await seed('Rv8');
    const { order } = await ctx.order({ deliveredHoursAgo: 5 * 24 });
    await db.run(ctx.tenant.id, () =>
      db.tx.insert(schema.notificationLedger).values({ tenantId: ctx.tenant.id, kind: 'review_request', subjectId: order.id, event: 'review_request', outcome: 'sent', createdAt: hoursAgo(3 * 24) }),
    );
    await ctx.job().runOnce();
    await ctx.job().runOnce();
    assert.equal(ctx.emails.length, 1);
    assert.match(ctx.emails[0]!.subject, /Lembrete/);
  });

  it('erasing a customer removes what they wrote and keeps the stars', async () => {
    const ctx = await seed('Rv9');
    const { order, customer } = await ctx.order();
    await db.run(ctx.tenant.id, async () => {
      await ctx.reviews().save({ tenantId: ctx.tenant.id, storeId: ctx.store.id, orderId: order.id, rating: 1, comment: 'Meu nome é Maria e moro na Rua X' }, new Date());
      await new DrizzleCustomerPrivacyRepository(db).erase(customer.id);
      const review = await ctx.reviews().findByOrder(order.id);
      assert.deepEqual([review?.rating, review?.comment], [1, null]);
    });
  });
});
