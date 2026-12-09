import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { eq } from 'drizzle-orm';
import type { EmailMessage, EmailSender } from '../../../shared/application/email-sender.port';
import { EnvelopeSecretVault } from '../../../shared/infrastructure/crypto/envelope-secret-vault';
import { LocalKeyEncryptionKey } from '../../../shared/infrastructure/crypto/local-key-encryption-key';
import * as schema from '../../../shared/infrastructure/persistence/schema';
import { causedBy, createSeedKit } from '../../../shared/infrastructure/persistence/testing/seed';
import { DrizzleGatewayCredentialRepository } from '../../payments/infrastructure/drizzle-gateway-credential.repository';
import { GetCarrierCredentialStatus, ReadCarrierCredentials, SaveCarrierCredentials } from '../application/carrier-credentials';
import { CarrierRegistry, defaultGateways } from '../application/carrier-gateway';
import { NotifyBuyerOfShipment } from '../application/notify-buyer-of-shipment';
import { RecordCarrierEvents, RecordShipmentNote, ListShipmentEvents, type ShipmentEventRecord } from '../application/shipment-events';
import { FakeCarrierGateway } from '../application/testing/fake-carrier-gateway';
import { AddShipment, UpdateShipment } from '../application/use-cases';
import { DrizzleNotificationLedger, DrizzleShipmentNotificationReader } from './drizzle-notifications';
import { DrizzleShipmentEventRepository } from './drizzle-shipment-events';

const url = process.env.TEST_DATABASE_URL;

class RecordingSender implements EmailSender {
  sent: EmailMessage[] = [];
  send(message: EmailMessage) {
    this.sent.push(message);
    return Promise.resolve({ success: true, provider: 'fake' });
  }
}

describe('carrier events against a migrated database', { skip: url ? false : 'TEST_DATABASE_URL is not set' }, () => {
  const kit = createSeedKit(url ?? 'postgres://unused');
  const { db } = kit;
  const events = new DrizzleShipmentEventRepository(db);
  const fake = new FakeCarrierGateway();
  const registry = new CarrierRegistry([...defaultGateways(), fake]);
  after(() => kit.close());
  before(() => undefined);

  async function seed() {
    const base = await kit.tenant();
    const { order } = await kit.paidOrder(base.tenant.id, base.store.id);
    const code = `FC${Math.floor(10_000_000 + Math.random() * 89_999_999)}`;
    const shipment = await new AddShipment(db, kit.orders(), undefined, registry, events).execute(base.tenant.id, order.id, {
      items: [{ orderItemId: order.items[0]!.id, quantity: 2 }],
      carrierCode: 'fakecarrier',
      trackingCode: code.toLowerCase(),
    });
    const sender = new RecordingSender();
    const notifier = new NotifyBuyerOfShipment(db, new DrizzleShipmentNotificationReader(db), new DrizzleNotificationLedger(db), sender, () => undefined);
    const record = new RecordCarrierEvents(db, kit.orders(), events, registry, notifier);
    const timeline = () => db.run(base.tenant.id, () => events.listForShipment(shipment.id));
    const pendingNotifications = () => db.run(base.tenant.id, async () => (await db.tx.select().from(schema.notificationLedger)).filter((row) => row.outcome === 'pending').length);
    // The notifier is fire and forget: wait until none of its ledger entries is still unsettled (slow machines included)
    const settled = async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
      for (let attempt = 0; attempt < 50 && (await pendingNotifications()) > 0; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 100));
    };
    return { ...base, order, shipment, code, sender, record, timeline, settled };
  }

  const event = (externalId: string, status: ShipmentEventRecord['status'], minutes: number) => ({
    externalId,
    occurredAt: new Date(Date.now() + minutes * 60_000),
    status,
    description: `evento ${externalId}`,
    location: 'Curitiba',
    raw: { id: externalId, token: 'secret-token' },
  });

  it('stores the creation and status-change events, normalizing the tracking code and keeping the carrier code', async () => {
    const ctx = await seed();
    assert.equal(ctx.shipment.carrierCode, 'fakecarrier');
    assert.equal(ctx.shipment.trackingCode, ctx.code, 'upper-cased');
    await new UpdateShipment(db, kit.orders(), undefined, undefined, registry, events).execute(ctx.tenant.id, ctx.order.id, ctx.shipment.id, { status: 'posted' });
    assert.deepEqual((await ctx.timeline()).map((row) => row.status).sort(), ['pending', 'posted']);
    const note = await new RecordShipmentNote(db, kit.orders(), events).execute(ctx.tenant.id, ctx.order.id, ctx.shipment.id, { description: 'Nota interna', visibleToBuyer: false });
    assert.equal(note.visibleToBuyer, false);
    const listed = await new ListShipmentEvents(db, kit.orders(), events).execute(ctx.tenant.id, ctx.order.id, ctx.shipment.id);
    assert.equal(listed.length, 3);
    const stored = await db.run(ctx.tenant.id, () => db.tx.select().from(schema.shipments).where(eq(schema.shipments.id, ctx.shipment.id)));
    assert.equal(stored[0]!.carrierCode, 'fakecarrier');
  });

  it('webhook pipeline over real tables: locates the shipment across tenants, dedupes, never regresses and e-mails the buyer once', async () => {
    const ctx = await seed();
    const other = await seed();
    const first = await ctx.record.execute('fakecarrier', 'webhook', [{ trackingCode: ctx.code, events: [event('e1', 'in_transit', 1), event('e2', 'in_transit', 2)] }]);
    assert.deepEqual(first, { shipments: 1, recorded: 2, duplicates: 0, statusChanges: 1 });
    await ctx.settled();
    assert.equal(ctx.sender.sent.length, 1);
    assert.match(ctx.sender.sent[0]!.text, new RegExp(ctx.code));

    const replay = await ctx.record.execute('fakecarrier', 'webhook', [{ trackingCode: ctx.code, events: [event('e1', 'in_transit', 1)] }]);
    assert.deepEqual([replay.recorded, replay.duplicates, replay.statusChanges], [0, 1, 0]);

    await ctx.record.execute('fakecarrier', 'webhook', [{ trackingCode: ctx.code, events: [event('e3', 'delivered', 30)] }]);
    await ctx.record.execute('fakecarrier', 'webhook', [{ trackingCode: ctx.code, events: [event('e0', 'in_transit', 5)] }]);
    await ctx.settled();
    const order = await kit.db.run(ctx.tenant.id, () => kit.orders().findById(ctx.order.id));
    assert.equal(order!.toSnapshot().shipments[0]!.status, 'delivered');
    assert.equal(ctx.sender.sent.length, 2);

    const rows = await ctx.timeline();
    const raw = rows.find((row) => row.externalId === 'e1')!;
    assert.deepEqual(raw.raw, { id: 'e1', token: '[redacted]' });
    assert.equal(raw.source, 'webhook:fakecarrier');

    // the other tenant's identical-looking shipment was not touched
    assert.equal((await other.timeline()).filter((row) => row.externalId).length, 0);
    assert.equal(other.sender.sent.length, 0);
  });

  it('the same event id is unique per shipment, but may exist on another shipment', async () => {
    const a = await seed();
    const b = await seed();
    const row = (ctx: typeof a): ShipmentEventRecord => ({
      id: randomUUID(),
      tenantId: ctx.tenant.id,
      shipmentId: ctx.shipment.id,
      occurredAt: new Date(),
      status: null,
      description: 'x',
      location: null,
      source: 'webhook:fakecarrier',
      externalId: 'same',
      visibleToBuyer: true,
      raw: null,
      createdAt: new Date(),
    });
    assert.equal(await db.run(a.tenant.id, () => events.insert(row(a))), true);
    assert.equal(await db.run(a.tenant.id, () => events.insert(row(a))), false);
    assert.equal(await db.run(b.tenant.id, () => events.insert(row(b))), true);
  });

  it('isolates tenants: no reads, and no events written onto another tenant\'s shipment', async () => {
    const a = await seed();
    const b = await seed();
    await a.record.execute('fakecarrier', 'webhook', [{ trackingCode: a.code, events: [event('iso', 'posted', 1)] }]);
    assert.equal((await db.run(b.tenant.id, () => events.listForShipment(a.shipment.id))).length, 0);
    assert.equal((await db.run(b.tenant.id, () => db.tx.select().from(schema.shipmentEvents).where(eq(schema.shipmentEvents.shipmentId, a.shipment.id)))).length, 0);
    const forged: ShipmentEventRecord = { id: randomUUID(), tenantId: a.tenant.id, shipmentId: a.shipment.id, occurredAt: new Date(), status: null, description: 'forged', location: null, source: 'manual', externalId: null, visibleToBuyer: true, raw: null, createdAt: new Date() };
    await assert.rejects(() => db.run(b.tenant.id, () => events.insert(forged)), causedBy(/row-level security|violates/));
    await assert.rejects(() => db.run(b.tenant.id, () => events.insert({ ...forged, tenantId: b.tenant.id })), causedBy(/foreign key/));
    await assert.rejects(() => new ListShipmentEvents(db, kit.orders(), events).execute(b.tenant.id, a.order.id, a.shipment.id), /not found/i);
  });

  it('the tracking lookup is a system-scope read and finds only the matching carrier + code', async () => {
    const a = await seed();
    const found = await db.runAsSystem(() => events.findShipmentsByTracking('fakecarrier', a.code));
    assert.deepEqual(found.map((locator) => [locator.tenantId, locator.orderId, locator.storeId, locator.shipmentId]), [[a.tenant.id, a.order.id, a.store.id, a.shipment.id]]);
    assert.deepEqual(await db.runAsSystem(() => events.findShipmentsByTracking('correios', a.code)), []);
    assert.deepEqual(await db.runAsSystem(() => events.findShipmentsByTracking('fakecarrier', 'FC00000000')), []);
    assert.deepEqual(await db.run(a.tenant.id, () => events.findShipmentsByTracking('fakecarrier', a.code)).then((rows) => rows.length), 1, 'own tenant');
    const outsider = await seed();
    assert.deepEqual(await db.run(outsider.tenant.id, () => events.findShipmentsByTracking('fakecarrier', a.code)), [], 'another tenant without the system scope sees nothing');
  });

  it('claims a shipment for polling atomically: exactly one of many racing instances wins per interval', async () => {
    const a = await seed();
    await new UpdateShipment(db, kit.orders(), undefined, undefined, registry, events).execute(a.tenant.id, a.order.id, a.shipment.id, { status: 'posted' });
    const now = new Date();
    const staleBefore = new Date(now.getTime() - 60_000);
    assert.equal((await db.runAsSystem(() => events.findDueForSync('fakecarrier', staleBefore, 1000))).some((due) => due.shipmentId === a.shipment.id), true);
    const results = await Promise.all(Array.from({ length: 6 }, () => db.run(a.tenant.id, () => events.claimForSync(a.shipment.id, staleBefore, now))));
    assert.equal(results.filter(Boolean).length, 1);
    assert.equal((await db.runAsSystem(() => events.findDueForSync('fakecarrier', staleBefore, 1000))).some((due) => due.shipmentId === a.shipment.id), false);
    const later = new Date(now.getTime() + 120_000);
    assert.equal(await db.run(a.tenant.id, () => events.claimForSync(a.shipment.id, new Date(later.getTime() - 60_000), later)), true, 'claimable again after the interval');
  });

  it('keeps per-tenant carrier credentials encrypted next to the payment keys and isolated by tenant and carrier', async () => {
    const a = await seed();
    const b = await seed();
    const kek = new LocalKeyEncryptionKey('k1', randomBytes(32));
    const vault = new EnvelopeSecretVault([kek], 'k1');
    const repository = new DrizzleGatewayCredentialRepository(db);
    const save = new SaveCarrierCredentials(db, repository, vault, registry);
    const status = await save.execute(a.tenant.id, a.store.id, 'fakecarrier', { secretKey: 'carrier-api-secret-123', publicKey: 'public-abc-12345678' });
    assert.equal(status.configured, true);
    assert.ok(!JSON.stringify(status).includes('carrier-api-secret-123'));
    const read = new ReadCarrierCredentials(db, repository, vault);
    assert.deepEqual(await read.execute(a.tenant.id, a.store.id, 'fakecarrier'), { secretKey: 'carrier-api-secret-123', publicKey: 'public-abc-12345678' });
    assert.equal(await read.execute(a.tenant.id, a.store.id, 'jadlog'), null);
    assert.equal(await read.execute(b.tenant.id, b.store.id, 'fakecarrier'), null);
    assert.equal((await new GetCarrierCredentialStatus(db, repository).execute(a.tenant.id, a.store.id, 'fakecarrier')).configured, true);
    const rows = await db.runAsSystem(() => db.tx.select().from(schema.paymentCredentials).where(eq(schema.paymentCredentials.storeId, a.store.id)));
    assert.deepEqual(rows.map((row) => row.provider), ['carrier:fakecarrier']);
    assert.ok(!rows[0]!.secretCiphertext.includes('carrier-api-secret-123'));
    await save.execute(a.tenant.id, a.store.id, 'fakecarrier', { secretKey: 'rotated-secret-4567' });
    assert.equal((await read.execute(a.tenant.id, a.store.id, 'fakecarrier'))!.secretKey, 'rotated-secret-4567', 'upsert');
    await assert.rejects(() => save.execute(a.tenant.id, a.store.id, 'nope', { secretKey: 'carrier-api-secret-123' }), /not found/i);
  });

  it('rejects malformed carrier codes and sources at the database', async () => {
    const a = await seed();
    await assert.rejects(() => db.run(a.tenant.id, () => db.tx.update(schema.shipments).set({ carrierCode: 'Bad Code' }).where(eq(schema.shipments.id, a.shipment.id))), causedBy(/check/));
    await assert.rejects(
      () => db.run(a.tenant.id, () => events.insert({ id: randomUUID(), tenantId: a.tenant.id, shipmentId: a.shipment.id, occurredAt: new Date(), status: null, description: 'x', location: null, source: 'somewhere', externalId: null, visibleToBuyer: true, raw: null, createdAt: new Date() })),
      causedBy(/check/),
    );
  });
});
