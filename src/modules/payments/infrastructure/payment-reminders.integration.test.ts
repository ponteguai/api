import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { eq } from 'drizzle-orm';
import type { BuyerWhatsapp, BuyerWhatsappResult } from '../../../shared/application/buyer-whatsapp.port';
import * as schema from '../../../shared/infrastructure/persistence/schema';
import { createSeedKit } from '../../../shared/infrastructure/persistence/testing/seed';
import { CreateCustomer } from '../../customers/application/use-cases';
import { DrizzleCustomerRepository } from '../../customers/infrastructure/drizzle-customer.repository';
import { CreateOrder, MarkOrderPaid } from '../../orders/application/use-cases';
import { DrizzleNotificationLedger } from '../../orders/infrastructure/drizzle-notifications';
import { DrizzleOrderingCatalog } from '../../orders/infrastructure/drizzle-order.repository';
import { GetStore, UpdateStore } from '../../tenancy/application/use-cases';
import { DrizzleStoreRepository } from '../../tenancy/infrastructure/drizzle-repositories';
import { RemindUnpaidOrders } from '../application/payment-reminders';
import { DrizzlePaymentReminderReader } from './drizzle-payment-reminders';

const url = process.env.TEST_DATABASE_URL;
const HOUR = 60 * 60_000;
const hoursAgo = (hours: number) => new Date(Date.now() - hours * HOUR);
const LINK = 'https://checkout.test/pay/abc';

describe('payment reminders against a migrated database', { skip: url ? false : 'TEST_DATABASE_URL is not set' }, () => {
  let kit: ReturnType<typeof createSeedKit>;
  let db: ReturnType<typeof createSeedKit>['db'];

  before(() => {
    kit = createSeedKit(url!);
    db = kit.db;
  });
  after(() => kit.close());

  const stores = () => new DrizzleStoreRepository(db);

  async function seed() {
    const base = await kit.tenant('Reminders Co');
    const messages: { storeId: string; phone: string; text: string }[] = [];
    let result: BuyerWhatsappResult = 'sent';
    // Other suites share the database: only this store's messages count
    const whatsapp: BuyerWhatsapp = { send: (message) => (message.storeId === base.store.id && messages.push(message), Promise.resolve(message.storeId === base.store.id ? result : 'sent')) };
    const job = () => new RemindUnpaidOrders(db, new DrizzlePaymentReminderReader(db), new DrizzleNotificationLedger(db), whatsapp);

    /** An unpaid order with a payment link, placed `ageHours` ago. */
    async function unpaidOrder(options: { ageHours?: number; phone?: string | null; expiresInHours?: number; link?: string | null } = {}) {
      const customer = await new CreateCustomer(db, new DrizzleCustomerRepository(db)).execute(base.tenant.id, {
        name: 'Maria Souza',
        ...(options.phone === null ? {} : { phone: options.phone ?? '(45) 99999-0000' }),
      });
      const order = await new CreateOrder(db, kit.orders(), new DrizzleOrderingCatalog(db)).execute(base.tenant.id, {
        storeId: base.store.id,
        customerId: customer.id,
        items: [{ description: 'Capinha', unitPriceCents: 2550, quantity: 2 }],
      });
      await db.run(base.tenant.id, async () => {
        await db.tx.update(schema.orders).set({ createdAt: hoursAgo(options.ageHours ?? 3) }).where(eq(schema.orders.id, order.id));
        if (options.link !== null) {
          await db.tx.insert(schema.payments).values({
            tenantId: base.tenant.id,
            orderId: order.id,
            storeId: base.store.id,
            provider: 'pagarme',
            checkoutUrl: options.link ?? LINK,
            status: 'pending',
            amountCents: 5100,
            expiresAt: new Date(Date.now() + (options.expiresInHours ?? 24 * 5) * HOUR),
          });
        }
      });
      return { customer, order };
    }
    const turnOn = (on = true) => new UpdateStore(db, stores()).execute(base.tenant.id, base.store.id, { notifyBuyersWhatsappOnUnpaid: on });
    const ledger = () => db.run(base.tenant.id, () => db.tx.select().from(schema.notificationLedger).where(eq(schema.notificationLedger.kind, 'payment_reminder_whatsapp')));
    const summary = async () => (await ledger()).map((row) => [row.subjectId, row.event, row.outcome]);
    return { ...base, messages, job, unpaidOrder, turnOn, ledger, summary, setResult: (next: BuyerWhatsappResult) => (result = next) };
  }

  it('is off by default and a store that has it off leaves no ledger row; turning it on applies to the orders already waiting', async () => {
    const ctx = await seed();
    assert.equal((await new GetStore(db, stores()).execute(ctx.tenant.id, ctx.store.id)).notifyBuyersWhatsappOnUnpaid, false);
    await ctx.unpaidOrder();
    await ctx.job().runOnce();
    assert.deepEqual([ctx.messages.length, (await ctx.ledger()).length], [0, 0]);

    const on = await ctx.turnOn();
    assert.equal(on.notifyBuyersWhatsappOnUnpaid, true);
    await ctx.job().runOnce();
    assert.equal(ctx.messages.length, 1);
    assert.deepEqual([ctx.messages[0]!.storeId, ctx.messages[0]!.phone], [ctx.store.id, '5545999990000']);
    assert.match(ctx.messages[0]!.text, /Maria/);
    assert.match(ctx.messages[0]!.text, /R\$\s?51,00/);
    assert.ok(ctx.messages[0]!.text.includes(LINK));
  });

  it('sends reminder 1 once even when several processes (replicas) run at the same time, and records it under its own kind', async () => {
    const ctx = await seed();
    await ctx.turnOn();
    const { order } = await ctx.unpaidOrder();
    await Promise.all([ctx.job().runOnce(), ctx.job().runOnce(), ctx.job().runOnce()]);
    await ctx.job().runOnce();
    assert.equal(ctx.messages.length, 1);
    assert.deepEqual(await ctx.summary(), [[order.id, 'reminder_1', 'sent']]);
  });

  it('waits until the order is 2 hours old, and does not look at orders older than 72 hours', async () => {
    const ctx = await seed();
    await ctx.turnOn();
    await ctx.unpaidOrder({ ageHours: 1 });
    await ctx.unpaidOrder({ ageHours: 80 });
    await ctx.job().runOnce();
    assert.deepEqual([ctx.messages.length, (await ctx.ledger()).length], [0, 0]);
  });

  it('sends reminder 2 after a day, but not right after the first one and not when the first found the link expired', async () => {
    const ctx = await seed();
    await ctx.turnOn();
    const reminded = await ctx.unpaidOrder({ ageHours: 25 });
    const expired = await ctx.unpaidOrder({ ageHours: 25 });
    const record = (subjectId: string, outcome: string, at: Date) =>
      db.run(ctx.tenant.id, () => db.tx.insert(schema.notificationLedger).values({ tenantId: ctx.tenant.id, kind: 'payment_reminder_whatsapp', subjectId, event: 'reminder_1', outcome, createdAt: at }));
    await record(reminded.order.id, 'sent', hoursAgo(23));
    await record(expired.order.id, 'skipped_expired', hoursAgo(23));
    await ctx.job().runOnce();
    await ctx.job().runOnce();
    assert.equal(ctx.messages.length, 1);
    assert.match(ctx.messages[0]!.text, /ainda aguarda o pagamento/);
    assert.deepEqual((await ctx.summary()).filter(([, event]) => event === 'reminder_2'), [[reminded.order.id, 'reminder_2', 'sent']]);

    const tooSoon = await ctx.unpaidOrder({ ageHours: 25 });
    await record(tooSoon.order.id, 'sent', hoursAgo(1));
    await ctx.job().runOnce();
    assert.equal(ctx.messages.length, 1, 'the second reminder keeps its distance from the first');
  });

  it('records skipped_expired, skipped_no_phone and skipped_no_channel instead of sending, and never retries them', async () => {
    const ctx = await seed();
    await ctx.turnOn();
    const expired = await ctx.unpaidOrder({ expiresInHours: -1 });
    const noPhone = await ctx.unpaidOrder({ phone: null });
    await ctx.job().runOnce();
    assert.equal(ctx.messages.length, 0);
    const byOrder = Object.fromEntries((await ctx.summary()).map(([id, , outcome]) => [id, outcome]));
    assert.equal(byOrder[expired.order.id], 'skipped_expired');
    assert.equal(byOrder[noPhone.order.id], 'skipped_no_phone');

    ctx.setResult('no_channel');
    const noChannel = await ctx.unpaidOrder();
    await ctx.job().runOnce();
    ctx.setResult('sent');
    await ctx.job().runOnce();
    assert.equal(ctx.messages.length, 1, 'tried once, then left alone');
    assert.equal(Object.fromEntries((await ctx.summary()).map(([id, , outcome]) => [id, outcome]))[noChannel.order.id], 'skipped_no_channel');
  });

  it('does not remind about paid orders, orders without a payment link or erased customers', async () => {
    const ctx = await seed();
    await ctx.turnOn();
    const paid = await ctx.unpaidOrder();
    await new MarkOrderPaid(db, kit.orders()).execute(ctx.tenant.id, paid.order.id);
    await ctx.unpaidOrder({ link: null });
    const erased = await ctx.unpaidOrder();
    await db.run(ctx.tenant.id, () => db.tx.update(schema.customers).set({ erasedAt: new Date() }).where(eq(schema.customers.id, erased.customer.id)));
    await ctx.job().runOnce();
    assert.deepEqual([ctx.messages.length, (await ctx.ledger()).length], [0, 0]);
  });

  it('reads each tenant in its own scope: another tenant\'s orders are neither reminded nor recorded for this one', async () => {
    const a = await seed();
    const b = await seed();
    await a.turnOn();
    await a.unpaidOrder();
    await b.unpaidOrder();
    await a.job().runOnce();
    assert.deepEqual([a.messages.length, (await a.ledger()).length], [1, 1]);
    assert.deepEqual([b.messages.length, (await b.ledger()).length], [0, 0]);
    const subjects = await db.run(b.tenant.id, () => db.tx.select().from(schema.notificationLedger));
    assert.equal(subjects.length, 0);
  });
});
