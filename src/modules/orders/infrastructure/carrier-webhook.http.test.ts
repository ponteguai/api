import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import 'reflect-metadata';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { RATE_LIMIT_STORE } from '../../../shared/application/rate-limit-store.port';
import { ENV } from '../../../shared/infrastructure/config/env';
import { AllExceptionsFilter } from '../../../shared/infrastructure/http/all-exceptions.filter';
import { InMemoryRateLimitStore } from '../../../shared/infrastructure/http/in-memory-rate-limit-store';
import { Order } from '../domain/order';
import { CARRIER_REGISTRY, CarrierRegistry, defaultGateways } from '../application/carrier-gateway';
import { RecordCarrierEvents } from '../application/shipment-events';
import type { ShipmentChange } from '../application/shipment-notifications';
import { FakeCarrierGateway, FAKE_SIGNATURE_HEADER, signFakePayload } from '../application/testing/fake-carrier-gateway';
import { InMemoryOrders, InMemoryShipmentEvents, passThroughRunner } from '../application/testing/in-memory';
import { AddShipment } from '../application/use-cases';
import { CarrierWebhookController } from './carrier-webhook.controller';

const TENANT = randomUUID();
const STORE = randomUUID();
const NOW = new Date('2026-03-01T12:00:00Z');
const SECRET = 'whsec-test';

describe('POST /webhooks/carriers/:carrier', () => {
  let app: NestExpressApplication;
  let base = '';
  const orders = new InMemoryOrders();
  const events = new InMemoryShipmentEvents();
  const changes: ShipmentChange[] = [];
  let orderId = '';

  before(async () => {
    const registry = new CarrierRegistry([...defaultGateways(), new FakeCarrierGateway()]);
    const order = Order.create({ id: randomUUID(), tenantId: TENANT, storeId: STORE, customerId: randomUUID(), items: [{ productId: null, description: 'Capinha', quantity: 1, unitPriceCents: 1000 }] }, () => randomUUID(), NOW);
    order.markPaid(NOW);
    await orders.insert(order);
    orderId = order.id;
    const clock = { newId: () => randomUUID(), now: () => NOW };
    const shipment = await new AddShipment(passThroughRunner, orders, clock, registry, events).execute(TENANT, order.id, {
      items: [{ orderItemId: order.toSnapshot().items[0]!.id, quantity: 1 }],
      carrierCode: 'fakecarrier',
      trackingCode: 'FC12345678',
    });
    events.locators.set('fakecarrier:FC12345678', [{ tenantId: TENANT, orderId: order.id, storeId: STORE, shipmentId: shipment.id, trackingCode: 'FC12345678' }]);
    const record = new RecordCarrierEvents(passThroughRunner, orders, events, registry, { shipmentStatusChanged: (change) => void changes.push(change) }, clock);
    const module = await Test.createTestingModule({
      controllers: [CarrierWebhookController],
      providers: [
        { provide: CARRIER_REGISTRY, useValue: registry },
        { provide: RecordCarrierEvents, useValue: record },
        { provide: ENV, useValue: { CARRIER_WEBHOOK_SECRETS: { fakecarrier: { signingSecret: SECRET } } } },
        { provide: RATE_LIMIT_STORE, useValue: new InMemoryRateLimitStore() },
      ],
    }).compile();
    app = module.createNestApplication<NestExpressApplication>({ rawBody: true });
    app.useGlobalFilters(new AllExceptionsFilter());
    await app.listen(0);
    base = (await app.getUrl()).replace('[::1]', 'localhost');
  });
  after(() => app.close());

  const body = JSON.stringify({ parcels: [{ code: 'fc12345678', events: [{ id: 'e1', at: '2026-03-01T13:00:00Z', status: 'in_transit', text: 'Em trânsito', where: 'Curitiba' }] }] });
  const post = (carrier: string, payload: string, signature?: string) =>
    fetch(`${base}/webhooks/carriers/${carrier}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(signature ? { [FAKE_SIGNATURE_HEADER]: signature } : {}) }, body: payload });

  it('verifies the signature over the raw body, records the events and moves the shipment', async () => {
    const response = await post('fakecarrier', body, signFakePayload(body, SECRET));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { received: 1, shipments: 1, recorded: 1, duplicates: 0, statusChanges: 1 });
    assert.equal((await orders.findById(orderId))!.toSnapshot().shipments[0]!.status, 'in_transit');
    assert.equal(changes.length, 1);

    const replay = await post('fakecarrier', body, signFakePayload(body, SECRET));
    assert.equal(replay.status, 200);
    assert.deepEqual(await replay.json(), { received: 1, shipments: 1, recorded: 0, duplicates: 1, statusChanges: 0 });
    assert.equal(changes.length, 1, 'a redelivery does not notify again');
  });

  it('answers 401 to a bad or missing signature and changes nothing', async () => {
    const tampered = body.replace('Curitiba', 'Lima');
    for (const signature of [signFakePayload(tampered, 'wrong'), signFakePayload(body, SECRET), undefined]) {
      const response = await post('fakecarrier', tampered, signature);
      assert.equal(response.status, 401);
      assert.doesNotMatch(await response.text(), new RegExp(SECRET));
    }
    assert.ok(!events.rows.some((row) => row.location === 'Lima'));
  });

  it('answers 404 for carriers that are unknown or have no webhook', async () => {
    assert.equal((await post('does-not-exist', body, 'x')).status, 404);
    assert.equal((await post('correios', body, 'x')).status, 404);
  });

  it('rejects an empty body', async () => {
    const response = await fetch(`${base}/webhooks/carriers/fakecarrier`, { method: 'POST' });
    assert.equal(response.status, 400);
  });
});
