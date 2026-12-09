import { ApiClient } from '../../lib/api.js';
import { createShipment } from '../../lib/members.js';
import { placeOrderFor } from '../../lib/orders.js';
import { expect, test } from '../fixtures/api.js';

const ITEM = [{ name: 'Fone Premium', priceCents: 10000 }];

interface Carrier {
  code: string;
  displayName: string;
  trackingUrlTemplate: string | null;
  landingPageUrl: string | null;
  codePattern: string | null;
  codeExample: string | null;
  capabilities: { fetchTrackingEvents: boolean; webhook: boolean };
}

interface ShipmentView {
  id: string;
  carrier: string | null;
  carrierCode: string | null;
  trackingCode: string | null;
  trackingUrl: string | null;
  status: string;
}

interface EventView {
  id: string;
  occurredAt: string;
  status: string | null;
  description: string;
  location: string | null;
  source: string;
  visibleToBuyer: boolean;
}

const publicShipments = (stack: { urls: { api: string } }, token: string) =>
  new ApiClient(stack.urls.api).get<{ shipments: { trackingUrl: string | null; events: { occurredAt: string; description: string; location: string | null; status: string | null }[] }[] }>(`/public/orders/${token}`, { anonymous: true });

test.describe('carriers catalog', () => {
  test('GET /v1/carriers lists the known carriers with link templates and code formats, for signed-in users only', async ({ provision, stack }) => {
    const shop = await provision();
    const carriers = await shop.api.get<Carrier[]>('/carriers');
    const byCode = new Map(carriers.map((carrier) => [carrier.code, carrier]));

    expect(byCode.get('correios')).toMatchObject({
      displayName: 'Correios',
      trackingUrlTemplate: 'https://rastreamento.correios.com.br/app/index.php?objetos={code}',
      codeExample: 'AB123456789BR',
      capabilities: { fetchTrackingEvents: false, webhook: false },
    });
    expect(new RegExp(byCode.get('correios')!.codePattern!).test('AB123456789BR')).toBe(true);
    for (const code of ['jadlog', 'loggi', 'total_express', 'azul_cargo', 'braspress', 'dhl', 'fedex', 'ups', 'outro']) expect(byCode.has(code), code).toBe(true);
    // Carriers without a documented deep link only have a landing page: no tracking link is derived for them
    expect(carriers.filter((carrier) => carrier.trackingUrlTemplate === null).length).toBeGreaterThan(0);
    for (const carrier of carriers.filter((item) => item.trackingUrlTemplate)) expect(carrier.trackingUrlTemplate, carrier.code).toContain('{code}');

    expect((await new ApiClient(stack.urls.api).raw('GET', '/carriers', { anonymous: true })).status).toBe(401);
  });
});

test.describe('shipments with a carrier', () => {
  test('a known carrier fills the name, normalizes the tracking code and derives the tracking link', async ({ provision, stack }) => {
    const shop = await provision({ products: ITEM });
    const { order } = await placeOrderFor(stack, shop);

    const id = await createShipment(shop.api, order, { carrierCode: 'correios', trackingCode: ' ab 123456789 br ' });
    const [shipment] = (await shop.api.get<{ shipments: ShipmentView[] }>(`/orders/${order.id}`)).shipments;
    expect(shipment).toMatchObject({
      id,
      carrier: 'Correios',
      carrierCode: 'correios',
      trackingCode: 'AB123456789BR',
      trackingUrl: 'https://rastreamento.correios.com.br/app/index.php?objetos=AB123456789BR',
    });
  });

  test('a free-text name that matches a known carrier is that carrier (Sedex = Correios); unknown names are free text and never validated', async ({ provision, stack }) => {
    const shop = await provision({ products: ITEM, });
    const first = await placeOrderFor(stack, shop);
    await createShipment(shop.api, first.order, { carrier: 'Sedex', trackingCode: 'AB123456789BR' });
    const second = await placeOrderFor(stack, shop);
    await createShipment(shop.api, second.order, { carrier: 'Transportadora do Zé', trackingCode: 'qualquer coisa 123' });

    const [sedex] = (await shop.api.get<{ shipments: ShipmentView[] }>(`/orders/${first.order.id}`)).shipments;
    // Treated as Correios: the tracking link is derived from the catalog (and the Correios code format is enforced below)
    expect(sedex).toMatchObject({ carrier: 'Sedex', trackingUrl: 'https://rastreamento.correios.com.br/app/index.php?objetos=AB123456789BR' });
    const third = await placeOrderFor(stack, shop);
    const badSedex = await shop.api.raw('POST', `/orders/${third.order.id}/shipments`, { body: { items: [{ orderItemId: third.order.items[0]!.id, quantity: 1 }], carrier: 'Sedex', trackingCode: 'ABC' } });
    expect(badSedex.status).toBe(400);
    const [free] = (await shop.api.get<{ shipments: ShipmentView[] }>(`/orders/${second.order.id}`)).shipments;
    // Free-text carriers are never validated; the code is only normalized (spaces removed)
    expect(free).toMatchObject({ carrier: 'Transportadora do Zé', carrierCode: null, trackingCode: 'qualquercoisa123', trackingUrl: null });
  });

  test('a wrong tracking-code format is a 400 with an example; "force" saves it anyway; the rule also applies to later edits', async ({ provision, stack }) => {
    const shop = await provision({ products: ITEM });
    const { order } = await placeOrderFor(stack, shop);
    const items = [{ orderItemId: order.items[0]!.id, quantity: 1 }];

    const rejected = await shop.api.raw('POST', `/orders/${order.id}/shipments`, { body: { items, carrierCode: 'correios', trackingCode: 'ABC' } });
    expect(rejected.status).toBe(400);
    const body = (await rejected.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe('validation_error');
    expect(body.error.message).toContain('AB123456789BR');
    expect(body.error.message).toContain('force');
    expect((await shop.api.get<{ shipments: unknown[] }>(`/orders/${order.id}`)).shipments).toHaveLength(0);

    const forced = await shop.api.post<ShipmentView>(`/orders/${order.id}/shipments`, { items, carrierCode: 'correios', trackingCode: 'ABC', force: true });
    expect(forced).toMatchObject({ trackingCode: 'ABC', carrierCode: 'correios' });

    const edit = await shop.api.raw('PATCH', `/orders/${order.id}/shipments/${forced.id}`, { body: { trackingCode: 'XYZ' } });
    expect(edit.status).toBe(400);
    const good = await shop.api.patch<ShipmentView>(`/orders/${order.id}/shipments/${forced.id}`, { trackingCode: 'cd987654321br' });
    expect(good.trackingCode).toBe('CD987654321BR');
    // Jadlog codes are numeric: a Correios-shaped code is refused there
    const other = await shop.api.raw('PATCH', `/orders/${order.id}/shipments/${forced.id}`, { body: { carrierCode: 'jadlog', trackingCode: 'AB123456789BR' } });
    expect(other.status).toBe(400);
  });

  test('the tracking link is only derived for carriers with a documented deep link', async ({ provision, stack }) => {
    const shop = await provision({ products: ITEM });
    const carriers = await shop.api.get<Carrier[]>('/carriers');
    const withoutLink = carriers.find((carrier) => carrier.trackingUrlTemplate === null && carrier.code !== 'outro' && carrier.codePattern === null)
      ?? carriers.find((carrier) => carrier.trackingUrlTemplate === null && carrier.code !== 'outro')!;
    const { order } = await placeOrderFor(stack, shop);
    await createShipment(shop.api, order, { carrierCode: withoutLink.code, trackingCode: withoutLink.codeExample ?? 'ABC123456', force: true });
    const [shipment] = (await shop.api.get<{ shipments: ShipmentView[] }>(`/orders/${order.id}`)).shipments;
    expect(shipment).toMatchObject({ carrierCode: withoutLink.code, trackingUrl: null });
  });
});

test.describe('shipment timeline', () => {
  test('manual events show in the buyer timeline newest first; internal notes stay internal', async ({ provision, stack }) => {
    const shop = await provision({ products: ITEM });
    const { order, placed } = await placeOrderFor(stack, shop);
    const shipmentId = await createShipment(shop.api, order, { carrierCode: 'correios', trackingCode: 'AB123456789BR' });
    const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
    const post = (body: Record<string, unknown>) => shop.api.post<EventView>(`/orders/${order.id}/shipments/${shipmentId}/events`, body);

    // Posted out of order on purpose: the timeline is ordered by when things happened, not by when they were typed
    await post({ description: 'Objeto em trânsito', location: 'Curitiba/PR', occurredAt: at(60) });
    await post({ description: 'Objeto postado', location: 'Foz do Iguaçu/PR', occurredAt: at(180) });
    await post({ description: 'Saiu para entrega', occurredAt: at(5) });
    const internal = await post({ description: 'Cliente pediu para segurar a entrega', visibleToBuyer: false, occurredAt: at(30) });
    expect(internal).toMatchObject({ visibleToBuyer: false, source: 'manual' });

    // "Remessa criada" is stamped when the shipment is created, so it is the newest of these (the others happened before)
    const staff = await shop.api.get<EventView[]>(`/orders/${order.id}/shipments/${shipmentId}/events`);
    expect(staff.map((event) => event.description)).toEqual(['Remessa criada', 'Saiu para entrega', 'Cliente pediu para segurar a entrega', 'Objeto em trânsito', 'Objeto postado']);

    const [shipment] = (await publicShipments(stack, placed.token)).shipments;
    expect(shipment!.events.map((event) => event.description)).toEqual(['Remessa criada', 'Saiu para entrega', 'Objeto em trânsito', 'Objeto postado']);
    expect(shipment!.events[2]).toMatchObject({ location: 'Curitiba/PR' });
    // Only what the buyer may see: no ids, no source, no internal notes
    expect(Object.keys(shipment!.events[0]!).sort()).toEqual(['description', 'location', 'occurredAt', 'status']);
    expect(shipment!.trackingUrl).toBe('https://rastreamento.correios.com.br/app/index.php?objetos=AB123456789BR');
  });

  test('status changes add their own events', async ({ provision, stack }) => {
    const shop = await provision({ products: ITEM });
    const { order, placed } = await placeOrderFor(stack, shop);
    const shipmentId = await createShipment(shop.api, order, { carrier: 'Correios', trackingCode: 'AB123456789BR' });
    await shop.api.patch(`/orders/${order.id}/shipments/${shipmentId}`, { status: 'posted' });
    await shop.api.patch(`/orders/${order.id}/shipments/${shipmentId}`, { status: 'in_transit' });

    const events = await shop.api.get<EventView[]>(`/orders/${order.id}/shipments/${shipmentId}/events`);
    expect(events.map((event) => event.status)).toEqual(['in_transit', 'posted', 'pending']);
    const [shipment] = (await publicShipments(stack, placed.token)).shipments;
    expect(shipment!.events.map((event) => event.status)).toEqual(['in_transit', 'posted', 'pending']);
  });

  test('an event dated in the future is a 422, a malformed date is a 400, and nothing is saved', async ({ provision, stack }) => {
    const shop = await provision({ products: ITEM });
    const { order } = await placeOrderFor(stack, shop);
    const shipmentId = await createShipment(shop.api, order);
    const events = `/orders/${order.id}/shipments/${shipmentId}/events`;

    const future = await shop.api.raw('POST', events, { body: { description: 'Do futuro', occurredAt: new Date(Date.now() + 24 * 3600_000).toISOString() } });
    expect(future.status).toBe(422);
    expect(((await future.json()) as { error: { code: string; message: string } }).error).toMatchObject({ code: 'business_rule_violation', message: expect.stringContaining('future') });
    expect((await shop.api.raw('POST', events, { body: { description: 'Data ruim', occurredAt: 'ontem' } })).status).toBe(400);
    expect((await shop.api.raw('POST', events, { body: { description: '' } })).status).toBe(400);
    // A few minutes of clock skew are tolerated; the present is fine
    expect((await shop.api.raw('POST', events, { body: { description: 'Agora', occurredAt: new Date(Date.now() + 60_000).toISOString() } })).status).toBe(201);
    expect((await shop.api.get<EventView[]>(events)).map((event) => event.description)).not.toContain('Do futuro');
  });

  test('events need the right role and the right tenant', async ({ provision, stack }) => {
    const [mine, theirs] = await Promise.all([provision({ products: ITEM }), provision({ products: ITEM })]);
    const { order } = await placeOrderFor(stack, mine);
    const shipmentId = await createShipment(mine.api, order);
    const events = `/orders/${order.id}/shipments/${shipmentId}/events`;

    expect((await theirs.api.raw('POST', events, { body: { description: 'Invasor' } })).status).toBe(404);
    expect((await theirs.api.raw('GET', events)).status).toBe(404);
    expect((await new ApiClient(stack.urls.api).raw('GET', events, { anonymous: true })).status).toBe(401);
  });
});
