import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import type { EmailMessage, EmailSender } from '../../../shared/application/email-sender.port';
import type { ImageReferences } from '../../../shared/application/image-references.port';
import * as schema from '../../../shared/infrastructure/persistence/schema';
import { TenantDatabase } from '../../../shared/infrastructure/persistence/tenant-database';
import { CreateProduct, ListProducts } from '../../catalog/application/use-cases';
import { DrizzleProductRepository } from '../../catalog/infrastructure/drizzle-product.repository';
import { CreateCustomer, ListCustomers } from '../../customers/application/use-cases';
import { DrizzleCustomerRepository } from '../../customers/infrastructure/drizzle-customer.repository';
import { CreateTenantForUser, UpsertClerkUser } from '../../identity/application/account-use-cases';
import { DrizzleMembershipRepository, DrizzleUserRepository } from '../../identity/infrastructure/drizzle-identity.repositories';
import { CreateStore, GetStore, UpdateStore } from '../../tenancy/application/use-cases';
import { DrizzleStoreRepository, DrizzleTenantRepository } from '../../tenancy/infrastructure/drizzle-repositories';
import { NotifyBuyerOfShipment } from '../application/notify-buyer-of-shipment';
import { AddShipment, CreateOrder, ListOrders, MarkOrderPaid, UpdateShipment } from '../application/use-cases';
import { DrizzleNotificationLedger, DrizzleShipmentNotificationReader } from './drizzle-notifications';
import { DrizzleOrderRepository, DrizzleOrderingCatalog } from './drizzle-order.repository';

const url = process.env.TEST_DATABASE_URL;

/** Drizzle wraps the driver error: the Postgres message is on `cause`. */
const causedBy = (pattern: RegExp) => (error: unknown) => {
  const cause = (error as { cause?: { message?: string } }).cause?.message ?? '';
  assert.match(cause, pattern);
  return true;
};

class RecordingSender implements EmailSender {
  sent: EmailMessage[] = [];
  send(message: EmailMessage) {
    this.sent.push(message);
    return Promise.resolve({ success: true, provider: 'fake' });
  }
}

describe('shipment e-mails, totals and store settings against a migrated database', { skip: url ? false : 'TEST_DATABASE_URL is not set' }, () => {
  let pool: Pool;
  let db: TenantDatabase;

  before(() => {
    pool = new Pool({ connectionString: url, max: 10 });
    db = new TenantDatabase(drizzle({ client: pool, schema }));
  });
  after(() => pool.end());

  const orders = () => new DrizzleOrderRepository(db);

  async function seed(options: { buyerEmail?: string | null } = {}) {
    const user = await new UpsertClerkUser(db, new DrizzleUserRepository(db)).execute({
      clerkUserId: `user_${randomUUID()}`,
      email: `owner-${randomUUID().slice(0, 8)}@example.com`,
      emailVerified: true,
      name: 'Owner',
    });
    const tenant = await new CreateTenantForUser(db, new DrizzleTenantRepository(db), new DrizzleMembershipRepository(db)).execute(user.id, { name: 'Tenant' });
    const store = await new CreateStore(db, new DrizzleStoreRepository(db)).execute(tenant.id, { name: 'Loja do Paraguai', slug: `s-${randomUUID().slice(0, 8)}` });
    const customer = await new CreateCustomer(db, new DrizzleCustomerRepository(db)).execute(tenant.id, {
      name: 'Maria Compradora',
      ...(options.buyerEmail === null ? { phone: '+55 45 99999-0000' } : { email: options.buyerEmail ?? `maria-${randomUUID().slice(0, 8)}@example.com` }),
    });
    const order = await new CreateOrder(db, orders(), new DrizzleOrderingCatalog(db)).execute(tenant.id, {
      storeId: store.id,
      customerId: customer.id,
      items: [{ description: 'Capinha', unitPriceCents: 2500, quantity: 2 }],
    });
    await new MarkOrderPaid(db, orders()).execute(tenant.id, order.id);
    const shipment = await new AddShipment(db, orders()).execute(tenant.id, order.id, {
      items: [{ orderItemId: order.items[0]!.id, quantity: 2 }],
      carrier: 'Correios',
      trackingCode: 'AB123456789BR',
      estimatedDeliveryDate: '2026-03-09',
    });
    const sender = new RecordingSender();
    const logs: string[] = [];
    const notifier = new NotifyBuyerOfShipment(db, new DrizzleShipmentNotificationReader(db), new DrizzleNotificationLedger(db), sender, (message) => logs.push(message));
    const update = new UpdateShipment(db, orders(), undefined, notifier);
    const ledger = () => db.run(tenant.id, () => db.tx.select().from(schema.notificationLedger));
    const pendingNotifications = async () => (await ledger()).filter((row) => row.outcome === 'pending').length;
    // The notifier is fire and forget: wait until none of its ledger entries is still unsettled (slow machines included)
    const settled = async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
      for (let attempt = 0; attempt < 50 && (await pendingNotifications()) > 0; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 100));
    };
    return { user, tenant, store, customer, order, shipment, sender, logs, notifier, update, ledger, settled };
  }

  it('e-mails the buyer once when the shipment is posted, even when the update is repeated by racing requests', async () => {
    const ctx = await seed();
    await ctx.update.execute(ctx.tenant.id, ctx.order.id, ctx.shipment.id, { status: 'posted' });
    await ctx.settled();
    assert.equal(ctx.sender.sent.length, 1);
    const email = ctx.sender.sent[0]!;
    assert.match(email.subject, /foi enviado - Loja do Paraguai/);
    assert.match(email.text, /AB123456789BR/);
    assert.equal(email.fromName, 'Loja do Paraguai');

    // Two instances handling the very same change at once: the unique ledger key lets exactly one through
    const change = { tenantId: ctx.tenant.id, orderId: ctx.order.id, shipment: { ...ctx.shipment, status: 'in_transit' as const }, previousStatus: 'posted' as const, items: [{ description: 'Capinha', quantity: 2 }] };
    await Promise.all([ctx.notifier.process(change), ctx.notifier.process(change), ctx.notifier.process(change)]);
    assert.equal(ctx.sender.sent.length, 1, 'posted and in_transit are the same "shipped" event');

    const rows = await ctx.ledger();
    assert.deepEqual(rows.map((row) => [row.kind, row.subjectId, row.event, row.outcome]), [['shipment_status', ctx.shipment.id, 'shipped', 'sent']]);

    await ctx.update.execute(ctx.tenant.id, ctx.order.id, ctx.shipment.id, { status: 'delivered' });
    await ctx.settled();
    assert.equal(ctx.sender.sent.length, 2);
    assert.match(ctx.sender.sent[1]!.subject, /entregue/);
    assert.deepEqual((await ctx.ledger()).map((row) => row.event).sort(), ['delivered', 'shipped']);
    assert.deepEqual(ctx.logs, []);
  });

  it('respects the store setting (default on, editable through the store settings) and records the skip', async () => {
    const ctx = await seed();
    const stores = () => new DrizzleStoreRepository(db);
    assert.equal((await new GetStore(db, stores()).execute(ctx.tenant.id, ctx.store.id)).notifyBuyersOnShipment, true, 'on by default');
    const off = await new UpdateStore(db, stores()).execute(ctx.tenant.id, ctx.store.id, { notifyBuyersOnShipment: false });
    assert.equal(off.notifyBuyersOnShipment, false);
    assert.equal((await new GetStore(db, stores()).execute(ctx.tenant.id, ctx.store.id)).notifyBuyersOnShipment, false, 'persisted');

    await ctx.update.execute(ctx.tenant.id, ctx.order.id, ctx.shipment.id, { status: 'posted' });
    await ctx.settled();
    assert.equal(ctx.sender.sent.length, 0);
    assert.deepEqual((await ctx.ledger()).map((row) => row.outcome), ['skipped_opt_out']);

    await new UpdateStore(db, stores()).execute(ctx.tenant.id, ctx.store.id, { notifyBuyersOnShipment: true });
    await ctx.update.execute(ctx.tenant.id, ctx.order.id, ctx.shipment.id, { status: 'delivered' });
    await ctx.settled();
    assert.equal(ctx.sender.sent.length, 1, 'turning it back on applies to later events');
  });

  it('skips orders whose buyer left no e-mail', async () => {
    const ctx = await seed({ buyerEmail: null });
    await ctx.update.execute(ctx.tenant.id, ctx.order.id, ctx.shipment.id, { status: 'posted' });
    await ctx.settled();
    assert.equal(ctx.sender.sent.length, 0);
    assert.deepEqual((await ctx.ledger()).map((row) => row.outcome), ['skipped_no_email']);
  });

  it('the shipment update itself is never affected by the notification', async () => {
    const ctx = await seed();
    const exploding = new NotifyBuyerOfShipment(
      db,
      { find: () => Promise.reject(new Error('reader down')) },
      new DrizzleNotificationLedger(db),
      ctx.sender,
      (message) => ctx.logs.push(message),
    );
    const shipment = await new UpdateShipment(db, orders(), undefined, exploding).execute(ctx.tenant.id, ctx.order.id, ctx.shipment.id, { status: 'posted' });
    await ctx.settled();
    assert.equal(shipment.status, 'posted');
    assert.equal(ctx.logs.length, 2, 'the e-mail path and the WhatsApp path each report the failure');
    assert.deepEqual(await ctx.ledger(), []);
  });

  it('WhatsApp: off by default and persisted when turned on; sends once per event to the order\'s phone, recorded under its own kind', async () => {
    const ctx = await seed({ buyerEmail: null });
    const stores = () => new DrizzleStoreRepository(db);
    const fresh = await new GetStore(db, stores()).execute(ctx.tenant.id, ctx.store.id);
    assert.deepEqual([fresh.notifyBuyersWhatsappOnOrder, fresh.notifyBuyersWhatsappOnShipment, fresh.notifyBuyersWhatsappOnRefund], [false, false, false], 'off by default');

    const messages: { storeId: string; phone: string; text: string }[] = [];
    const notifier = new NotifyBuyerOfShipment(db, new DrizzleShipmentNotificationReader(db), new DrizzleNotificationLedger(db), ctx.sender, (message) => ctx.logs.push(message), {
      send: (message) => (messages.push(message), Promise.resolve('sent' as const)),
    });
    const change = { tenantId: ctx.tenant.id, orderId: ctx.order.id, shipment: { ...ctx.shipment, status: 'posted' as const }, previousStatus: 'pending' as const, items: [{ description: 'Capinha', quantity: 2 }] };

    await notifier.processWhatsapp(change);
    assert.equal(messages.length, 0, 'off: nothing is sent and nothing is recorded');
    assert.deepEqual(await ctx.ledger(), []);

    const on = await new UpdateStore(db, stores()).execute(ctx.tenant.id, ctx.store.id, { notifyBuyersWhatsappOnShipment: true });
    assert.equal(on.notifyBuyersWhatsappOnShipment, true);
    assert.equal((await new GetStore(db, stores()).execute(ctx.tenant.id, ctx.store.id)).notifyBuyersWhatsappOnShipment, true, 'persisted');

    await Promise.all([notifier.processWhatsapp(change), notifier.processWhatsapp(change)]);
    assert.equal(messages.length, 1, 'once per (shipment, event), even when two instances race');
    assert.deepEqual([messages[0]!.storeId, messages[0]!.phone], [ctx.store.id, '5545999990000']);
    assert.match(messages[0]!.text, /foi enviado/);
    assert.deepEqual((await ctx.ledger()).map((row) => [row.kind, row.event, row.outcome]), [['shipment_status_whatsapp', 'shipped', 'sent']]);
  });

  it('keeps the ledger tenant-private: another tenant sees nothing and cannot write rows for it', async () => {
    const a = await seed();
    const b = await seed();
    await a.update.execute(a.tenant.id, a.order.id, a.shipment.id, { status: 'posted' });
    await a.settled();
    assert.equal((await a.ledger()).length, 1);
    assert.equal((await b.ledger()).length, 0);
    assert.equal((await db.run(b.tenant.id, () => db.tx.select().from(schema.notificationLedger).where(eq(schema.notificationLedger.subjectId, a.shipment.id)))).length, 0);
    await assert.rejects(db.run(b.tenant.id, () => new DrizzleNotificationLedger(db).claim({ tenantId: a.tenant.id, subjectId: randomUUID(), event: 'shipped' })), causedBy(/row-level security/));
    await assert.rejects(pool.query(`insert into notification_ledger (tenant_id, kind, subject_id, event) values ($1, 'shipment_status', $2, 'oops')`, [a.tenant.id, randomUUID()]));
  });

  it('stores logos from our own storage (plain http in development) but still refuses other schemes at the database', async () => {
    const ctx = await seed();
    const own = 'http://localhost:3001/v1/dev-uploads/';
    const images: ImageReferences = { owns: (candidate) => candidate.startsWith(own), assertUsable: () => Promise.resolve() };
    const logo = `${own}${ctx.tenant.id}/${ctx.store.id}/logo/${randomUUID()}.png`;
    const updated = await new UpdateStore(db, new DrizzleStoreRepository(db), images).execute(ctx.tenant.id, ctx.store.id, { logoUrl: logo });
    assert.equal(updated.logoUrl, logo);
    assert.equal((await new GetStore(db, new DrizzleStoreRepository(db)).execute(ctx.tenant.id, ctx.store.id)).logoUrl, logo);
    await assert.rejects(db.run(ctx.tenant.id, () => db.tx.update(schema.stores).set({ logoUrl: 'ftp://x.example.com/logo.png' }).where(eq(schema.stores.id, ctx.store.id))), causedBy(/stores_logo_url_check/));
  });

  it('counts every row that matches the filters in the tenant, ignoring paging and other tenants', async () => {
    const a = await seed();
    const b = await seed();
    const products = new CreateProduct(db, new DrizzleProductRepository(db));
    for (const [sku, name] of [['CAB-1', 'Cabo USB'], ['CAB-2', 'Cabo HDMI'], ['FON-1', 'Fone']] as const) {
      await products.execute(a.tenant.id, { sku, name, retailPriceCents: 1000 });
    }
    await products.execute(b.tenant.id, { sku: 'CAB-9', name: 'Cabo do vizinho', retailPriceCents: 1000 });
    const listProducts = new ListProducts(db, new DrizzleProductRepository(db));
    const all = await listProducts.execute(a.tenant.id, { limit: 1, offset: 0 });
    assert.deepEqual([all.items.length, all.total], [1, 3]);
    const search = await listProducts.execute(a.tenant.id, { q: 'cabo', limit: 1 });
    assert.deepEqual([search.items.length, search.total], [1, 2]);
    assert.equal((await listProducts.execute(a.tenant.id, { q: '100%_' })).total, 0, 'wildcards are literal');
    assert.equal((await listProducts.execute(a.tenant.id, { active: false })).total, 0);
    assert.equal((await listProducts.execute(a.tenant.id, { offset: 50 })).total, 3, 'a page past the end still reports the total');

    const customers = new ListCustomers(db, new DrizzleCustomerRepository(db));
    assert.equal((await customers.execute(a.tenant.id, { limit: 1 })).total, 1);
    assert.equal((await customers.execute(a.tenant.id, { q: 'maria' })).total, 1);
    assert.equal((await customers.execute(a.tenant.id, { q: 'ninguem' })).total, 0);

    const list = new ListOrders(db, orders());
    const aOrders = await list.execute(a.tenant.id, { limit: 1 });
    assert.deepEqual([aOrders.items.length, aOrders.total], [1, 1]);
    assert.equal((await list.execute(a.tenant.id, { status: 'paid' })).total, 0);
    assert.equal((await list.execute(a.tenant.id, { q: 'maria' })).total, 1);
    assert.equal((await list.execute(a.tenant.id, { storeId: b.store.id })).total, 0, 'another tenant\'s store matches nothing');
    assert.equal((await list.execute(randomUUID())).total, 0);
  });
});
