import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';
import { BusinessRuleError, NotFoundError, UnauthenticatedError, ValidationError } from '../../../shared/domain/errors';
import { Order } from '../domain/order';
import { CarrierRegistry, defaultGateways } from './carrier-gateway';
import { CarrierTrackingSync } from './carrier-sync';
import { ListShipmentEvents, RecordCarrierEvents, RecordShipmentNote, sanitizeRaw, type ShipmentLocator } from './shipment-events';
import type { ShipmentChange, ShipmentNotifier } from './shipment-notifications';
import { FakeCarrierGateway, FAKE_SIGNATURE_HEADER, signFakePayload } from './testing/fake-carrier-gateway';
import { InMemoryOrders, InMemoryShipmentEvents, passThroughRunner } from './testing/in-memory';
import { AddShipment, UpdateShipment } from './use-cases';
import type { ReadCarrierCredentials } from './carrier-credentials';

const TENANT = randomUUID();
const STORE = randomUUID();
const NOW = new Date('2026-03-01T12:00:00Z');
const clock = { newId: () => randomUUID(), now: () => NOW };

class RecordingNotifier implements ShipmentNotifier {
  changes: ShipmentChange[] = [];
  shipmentStatusChanged(change: ShipmentChange) {
    this.changes.push(change);
  }
}

async function setup(options: { carrier?: string; trackingCode?: string } = {}) {
  const orders = new InMemoryOrders();
  const events = new InMemoryShipmentEvents();
  const fake = new FakeCarrierGateway();
  const registry = new CarrierRegistry([...defaultGateways(), fake]);
  const notifier = new RecordingNotifier();
  const order = Order.create(
    { id: randomUUID(), tenantId: TENANT, storeId: STORE, customerId: randomUUID(), items: [{ productId: null, description: 'Capinha', quantity: 2, unitPriceCents: 2500 }] },
    () => randomUUID(),
    NOW,
  );
  order.markPaid(NOW);
  await orders.insert(order);
  const add = new AddShipment(passThroughRunner, orders, clock, registry, events);
  const shipment = await add.execute(TENANT, order.id, {
    items: [{ orderItemId: order.toSnapshot().items[0]!.id, quantity: 2 }],
    carrierCode: options.carrier ?? 'fakecarrier',
    trackingCode: options.trackingCode ?? 'fc12345678',
  });
  const locator: ShipmentLocator = { tenantId: TENANT, orderId: order.id, storeId: STORE, shipmentId: shipment.id, trackingCode: shipment.trackingCode! };
  events.locators.set(`fakecarrier:${shipment.trackingCode}`, [locator]);
  const record = new RecordCarrierEvents(passThroughRunner, orders, events, registry, notifier, clock);
  const statusOf = async () => (await orders.findById(order.id))!.toSnapshot().shipments[0]!.status;
  return { orders, events, fake, registry, notifier, order, shipment, locator, record, add, statusOf };
}

const at = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);

describe('shipment timeline (manual)', () => {
  it('writes a pending event on creation and an event for every status change, with the normalized tracking code', async () => {
    const { orders, events, registry, shipment, order } = await setup();
    assert.equal(shipment.trackingCode, 'FC12345678');
    assert.equal(shipment.carrier, 'Fake Carrier');
    assert.deepEqual((await events.listForShipment(shipment.id)).map((row) => [row.status, row.source]), [['pending', 'manual']]);
    const update = new UpdateShipment(passThroughRunner, orders, clock, undefined, registry, events);
    await update.execute(TENANT, order.id, shipment.id, { status: 'posted' });
    await update.execute(TENANT, order.id, shipment.id, { notes: 'same status, no event' });
    assert.deepEqual((await events.listForShipment(shipment.id)).map((row) => row.status).sort(), ['pending', 'posted']);
  });

  it('rejects a tracking code in the wrong format unless forced', async () => {
    const { orders, events, registry, shipment, order } = await setup();
    const update = new UpdateShipment(passThroughRunner, orders, clock, undefined, registry, events);
    await assert.rejects(() => update.execute(TENANT, order.id, shipment.id, { trackingCode: 'abc' }), ValidationError);
    const forced = await update.execute(TENANT, order.id, shipment.id, { trackingCode: 'abc', force: true });
    assert.equal(forced.trackingCode, 'ABC', 'still normalized');
  });

  it('records notes (visible to the buyer by default), lists them newest first and validates input', async () => {
    const { orders, events, shipment, order } = await setup();
    const note = new RecordShipmentNote(passThroughRunner, orders, events, clock);
    const first = await note.execute(TENANT, order.id, shipment.id, { description: 'Saiu do centro de distribuição', location: 'Foz do Iguaçu', occurredAt: '2026-03-01T10:00:00Z' });
    assert.equal(first.visibleToBuyer, true);
    assert.equal(first.source, 'manual');
    const internal = await note.execute(TENANT, order.id, shipment.id, { description: 'Cliente pediu para esperar', visibleToBuyer: false });
    assert.equal(internal.visibleToBuyer, false);
    const list = await new ListShipmentEvents(passThroughRunner, orders, events).execute(TENANT, order.id, shipment.id);
    assert.ok(list.some((row) => row.id === internal.id));
    assert.deepEqual(list.map((row) => row.occurredAt.getTime()), list.map((row) => row.occurredAt.getTime()).sort((a, b) => b - a), 'newest first');
    assert.equal(list.at(-1)!.id, first.id);
    await assert.rejects(() => note.execute(TENANT, order.id, shipment.id, { description: '  ' }), ValidationError);
    await assert.rejects(() => note.execute(TENANT, order.id, shipment.id, { description: 'x', occurredAt: 'yesterday' }), ValidationError);
    await assert.rejects(() => note.execute(TENANT, order.id, shipment.id, { description: 'x', occurredAt: '2030-01-01T00:00:00Z' }), BusinessRuleError, 'well-formed but impossible: 422, not 400');
    await assert.rejects(() => note.execute(TENANT, order.id, shipment.id, { description: 'x', visibleToBuyer: 'no' }), ValidationError);
    await assert.rejects(() => note.execute(TENANT, order.id, randomUUID(), { description: 'x' }), NotFoundError);
    await assert.rejects(() => new ListShipmentEvents(passThroughRunner, orders, events).execute(TENANT, order.id, randomUUID()), NotFoundError);
  });
});

describe('carrier integration pipeline (FakeCarrierGateway)', () => {
  const secrets = { signingSecret: 's3cret' };
  const payload = (events: { id: string; at: Date; status: 'posted' | 'in_transit' | 'delivered' | null; text: string; token?: string }[]) =>
    JSON.stringify({ parcels: [{ code: 'FC12345678', events: events.map((event) => ({ ...event, at: event.at.toISOString() })) }] });
  const verified = (fake: FakeCarrierGateway, body: string, signature = signFakePayload(body, secrets.signingSecret)) =>
    fake.parseWebhook(({ [FAKE_SIGNATURE_HEADER]: signature }), Buffer.from(body), secrets);

  it('webhook -> events -> status -> buyer notification, deduplicated and never regressing', async () => {
    const { fake, record, events, shipment, notifier, statusOf } = await setup();
    const body = payload([
      { id: 'e1', at: at(1), status: 'posted', text: 'Objeto postado' },
      { id: 'e2', at: at(5), status: 'in_transit', text: 'Em trânsito', token: 'leak-me' },
    ]);
    const first = await record.execute('fakecarrier', 'webhook', verified(fake, body));
    assert.deepEqual(first, { shipments: 1, recorded: 2, duplicates: 0, statusChanges: 1 });
    assert.equal(await statusOf(), 'in_transit');
    assert.equal(notifier.changes.length, 1);
    assert.equal(notifier.changes[0]!.previousStatus, 'pending');
    assert.equal(notifier.changes[0]!.shipment.status, 'in_transit');
    const stored = (await events.listForShipment(shipment.id)).filter((row) => row.externalId);
    assert.deepEqual(stored.map((row) => [row.source, row.externalId]).sort(), [['webhook:fakecarrier', 'e1'], ['webhook:fakecarrier', 'e2']]);
    assert.ok(!JSON.stringify(stored).includes('leak-me'), 'raw payload is redacted');

    // same delivery again: nothing recorded, nothing notified
    const replay = await record.execute('fakecarrier', 'webhook', verified(fake, body));
    assert.deepEqual(replay, { shipments: 1, recorded: 0, duplicates: 2, statusChanges: 0 });
    assert.equal(notifier.changes.length, 1);

    // delivered, then a late "in transit" event arriving out of order: stays delivered
    await record.execute('fakecarrier', 'webhook', verified(fake, payload([{ id: 'e3', at: at(60), status: 'delivered', text: 'Entregue' }])));
    assert.equal(await statusOf(), 'delivered');
    const late = await record.execute('fakecarrier', 'webhook', verified(fake, payload([{ id: 'e0', at: at(3), status: 'in_transit', text: 'Atrasado' }])));
    assert.deepEqual([late.recorded, late.statusChanges], [1, 0]);
    assert.equal(await statusOf(), 'delivered');
    assert.equal(notifier.changes.length, 2);
    assert.equal(notifier.changes[1]!.shipment.status, 'delivered');
  });

  it('applies the events of one delivery in time order and skips ahead through the state machine', async () => {
    const { fake, record, statusOf, notifier } = await setup();
    const body = payload([
      { id: 'b', at: at(10), status: 'delivered', text: 'Entregue' },
      { id: 'a', at: at(2), status: 'in_transit', text: 'Em trânsito' },
    ]);
    await record.execute('fakecarrier', 'webhook', verified(fake, body));
    assert.equal(await statusOf(), 'delivered');
    assert.equal(notifier.changes.length, 1);
  });

  it('keeps informative events (no status) on the timeline without touching the shipment', async () => {
    const { fake, record, statusOf, events, shipment, notifier } = await setup();
    const result = await record.execute('fakecarrier', 'webhook', verified(fake, payload([{ id: 'info', at: at(1), status: null, text: 'Tentativa de contato' }])));
    assert.deepEqual([result.recorded, result.statusChanges], [1, 0]);
    assert.equal(await statusOf(), 'pending');
    assert.equal(notifier.changes.length, 0);
    assert.equal((await events.listForShipment(shipment.id)).filter((row) => row.externalId).length, 1);
  });

  it('ignores tracking codes no shipment has, and unknown carriers are a 404', async () => {
    const { fake, record, notifier } = await setup();
    const body = JSON.stringify({ parcels: [{ code: 'FC99999999', events: [{ id: 'x', at: NOW.toISOString(), status: 'delivered', text: 'x' }] }] });
    assert.deepEqual(await record.execute('fakecarrier', 'webhook', verified(fake, body)), { shipments: 0, recorded: 0, duplicates: 0, statusChanges: 0 });
    assert.equal(notifier.changes.length, 0);
    await assert.rejects(() => record.execute('nope', 'webhook', []), NotFoundError);
  });

  it('rejects a bad, missing or unconfigured signature', async () => {
    const { fake } = await setup();
    const body = payload([{ id: 'e1', at: at(1), status: 'posted', text: 'x' }]);
    assert.throws(() => verified(fake, body, 'deadbeef'), UnauthenticatedError);
    assert.throws(() => verified(fake, body, ''), UnauthenticatedError);
    assert.throws(() => fake.parseWebhook({}, Buffer.from(body), secrets), UnauthenticatedError);
    assert.throws(() => fake.parseWebhook({ [FAKE_SIGNATURE_HEADER]: signFakePayload(body, 'other') }, Buffer.from(body), secrets), UnauthenticatedError);
    assert.throws(() => fake.parseWebhook({ [FAKE_SIGNATURE_HEADER]: signFakePayload(body, 'x') }, Buffer.from(body), {}), UnauthenticatedError);
  });

  it('keeps the events but leaves the status when the shipment cannot take it (no carrier name)', async () => {
    const { orders, events, registry, locator, shipment } = await setup();
    // A shipment with a free-text carrier and a status the domain refuses to reach is simulated by a failing order rule
    const failing = new InMemoryOrders();
    const order = (await orders.findById(locator.orderId))!;
    const snapshot = order.toSnapshot();
    snapshot.shipments[0]!.carrier = null;
    await failing.insert(Order.rehydrate(snapshot));
    const record = new RecordCarrierEvents(passThroughRunner, failing, events, registry, undefined, clock);
    const result = await record.executeFor(locator, 'fakecarrier', [{ externalId: 'z1', occurredAt: at(1), status: 'posted', description: 'Postado', location: null }]);
    assert.deepEqual([result.recorded, result.statusChanges], [1, 0]);
    assert.equal((await events.listForShipment(shipment.id)).filter((row) => row.externalId === 'z1').length, 1);
  });
});

describe('CarrierTrackingSync', () => {
  const credentials = (value: { secretKey: string; publicKey: null } | null) => ({ execute: () => Promise.resolve(value) }) as unknown as ReadCarrierCredentials;

  it('does nothing while no registered gateway can be polled', async () => {
    const { events, record } = await setup();
    const sync = new CarrierTrackingSync({ runner: passThroughRunner, registry: new CarrierRegistry(), events, credentials: credentials(null), record, staleAfterMs: 1000, batchSize: 5, log: () => undefined });
    assert.equal(sync.enabled, false);
    assert.deepEqual(await sync.runOnce(), { polled: 0, recorded: 0, statusChanges: 0, failures: 0, skippedWithoutCredentials: 0 });
  });

  it('polls with the tenant credentials, records what came back and claims each shipment once per interval', async () => {
    const { events, record, registry, fake, statusOf } = await setup();
    fake.nextPollEvents = [{ externalId: 'p1', occurredAt: at(1), status: 'in_transit', description: 'Em trânsito', location: 'Curitiba' }];
    const options = { runner: passThroughRunner, registry, events, credentials: credentials({ secretKey: 'k', publicKey: null }), record, staleAfterMs: 1000, batchSize: 5, log: () => undefined, clock: () => NOW };
    const sync = new CarrierTrackingSync(options);
    assert.equal(sync.enabled, true);
    assert.deepEqual(await sync.runOnce(), { polled: 1, recorded: 1, statusChanges: 1, failures: 0, skippedWithoutCredentials: 0 });
    assert.equal(fake.polled[0]!.trackingCode, 'FC12345678');
    assert.equal(fake.polled[0]!.credentials.secretKey, 'k');
    assert.equal(await statusOf(), 'in_transit');
    const again = await sync.runOnce();
    assert.equal(again.polled, 0, 'already claimed in this interval');
  });

  it('skips shipments of tenants without credentials and logs failures without leaking the carrier message', async () => {
    const first = await setup();
    const noCreds = new CarrierTrackingSync({ runner: passThroughRunner, registry: first.registry, events: first.events, credentials: credentials(null), record: first.record, staleAfterMs: 1000, batchSize: 5, log: () => undefined });
    assert.equal((await noCreds.runOnce()).skippedWithoutCredentials, 1);

    const second = await setup();
    second.fake.pollError = new TypeError('boom for tracking FC12345678 of maria@example.com');
    const logs: string[] = [];
    const failing = new CarrierTrackingSync({ runner: passThroughRunner, registry: second.registry, events: second.events, credentials: credentials({ secretKey: 'k', publicKey: null }), record: second.record, staleAfterMs: 1000, batchSize: 5, log: (message) => logs.push(message) });
    assert.equal((await failing.runOnce()).failures, 1);
    assert.deepEqual(logs, ['carrier sync failed for fakecarrier: TypeError']);
  });
});

describe('sanitizeRaw', () => {
  it('masks sensitive keys at any depth, caps sizes and drops oversized payloads', () => {
    assert.equal(sanitizeRaw(undefined), null);
    assert.deepEqual(sanitizeRaw({ a: 1, token: 'x', nested: { Authorization: 'Bearer y', ok: 'fine' }, list: [{ email: 'a@b.c', city: 'Foz' }] }), {
      a: 1,
      token: '[redacted]',
      nested: { Authorization: '[redacted]', ok: 'fine' },
      list: [{ email: '[redacted]', city: 'Foz' }],
    });
    const long = sanitizeRaw({ text: 'x'.repeat(900) }) as { text: string };
    assert.equal(long.text.length, 501);
    assert.deepEqual(sanitizeRaw({ rows: Array.from({ length: 50 }, (_, i) => ({ i, text: 'y'.repeat(300) })) }), { truncated: true });
  });
});
