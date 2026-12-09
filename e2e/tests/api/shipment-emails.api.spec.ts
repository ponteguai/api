import { inboxFor } from '../../lib/inbox.js';
import { getOrder, listOrders, placeOrder, provisionStore, uniqueSuffix, type ProvisionedStore } from '../../lib/platform.js';
import type { StackState } from '../../lib/state.js';
import { expect, test } from '../fixtures/api.js';

const PRODUCTS = [{ name: 'Carregador Turbo', priceCents: 8990 }];

/** Order of one product, paid, with one shipment (carrier + tracking code); returns what the specs need. */
async function paidOrderWithShipment(stack: StackState, shop: ProvisionedStore, buyerEmail: string, shipment: { carrier: string; trackingCode: string }) {
  const placed = await placeOrder(stack, shop.slug, [{ productId: shop.products[0]!.id, quantity: 1 }], { email: buyerEmail, name: 'Maria Compradora' });
  const summary = (await listOrders(shop.api)).find((order) => order.id.slice(0, 8).toUpperCase() === placed.reference)!;
  await shop.api.post(`/orders/${summary.id}/mark-paid`);
  const detail = await getOrder(shop.api, summary.id);
  await shop.api.post(`/orders/${detail.id}/shipments`, { items: [{ orderItemId: detail.items[0]!.id, quantity: 1 }], ...shipment });
  const [created] = (await getOrder(shop.api, detail.id)).shipments;
  return { reference: placed.reference, orderId: detail.id, shipmentId: created!.id };
}

const patchShipment = (shop: ProvisionedStore, orderId: string, shipmentId: string, body: Record<string, unknown>) => shop.api.patch(`/orders/${orderId}/shipments/${shipmentId}`, body);

test.describe('buyer e-mails (fake SMTP sink)', () => {
  test('the order confirmation arrives once, under the store name, with the store as Reply-To', async ({ provision, stack }) => {
    const shop = await provision({ products: PRODUCTS, storeName: 'Loja Correio', settings: { contactEmail: 'contato@lojacorreio.e2e' } });
    const buyer = `comprador-${uniqueSuffix()}@e2e.test`;
    const placed = await placeOrder(stack, shop.slug, [{ productId: shop.products[0]!.id, quantity: 1 }], { email: buyer });

    await expect.poll(async () => (await inboxFor(stack, buyer)).length, { message: 'order confirmation' }).toBe(1);
    const [message] = await inboxFor(stack, buyer);
    expect(message!.subject).toContain(placed.reference);
    expect(message!.from).toContain('Loja Correio');
    expect(message!.replyTo).toContain('contato@lojacorreio.e2e');
  });

  test('a shipment going to "posted" sends exactly one e-mail; later steps only send their own', async ({ provision, stack }) => {
    const shop = await provision({ products: PRODUCTS, storeName: 'Loja Correio', settings: { contactEmail: 'contato@lojacorreio.e2e' } });
    const buyer = `comprador-${uniqueSuffix()}@e2e.test`;
    const { reference, orderId, shipmentId } = await paidOrderWithShipment(stack, shop, buyer, { carrier: 'Correios', trackingCode: 'AA123456789BR' });
    await expect.poll(async () => (await inboxFor(stack, buyer)).length, { message: 'order confirmation' }).toBe(1);

    // Creating the shipment (status "pending") sends nothing; "posted" sends the "enviado" e-mail
    await patchShipment(shop, orderId, shipmentId, { status: 'posted' });
    const shipped = () => inboxFor(stack, buyer).then((messages) => messages.filter((message) => /enviado/i.test(message.subject)));
    await expect.poll(async () => (await shipped()).length, { message: 'shipping e-mail' }).toBe(1);

    const [email] = await shipped();
    expect(email!.envelopeTo).toEqual([buyer]);
    expect(email!.subject).toContain(reference);
    expect(email!.from).toContain('Loja Correio');
    expect(email!.replyTo).toContain('contato@lojacorreio.e2e');
    expect(email!.text).toContain('AA123456789BR');
    expect(email!.text).toContain('Correios');
    expect(email!.html).toContain('AA123456789BR');
    // Correios shipments carry a tracking link (no order-page link: the token cannot be recovered)
    expect(email!.html).toMatch(/https?:\/\/[^"]*correios[^"]*/i);

    // "in_transit" right after "posted" is the same event: still one shipping e-mail. "delivered" is its own e-mail
    await patchShipment(shop, orderId, shipmentId, { status: 'in_transit' });
    await patchShipment(shop, orderId, shipmentId, { status: 'delivered' });
    await expect.poll(async () => (await inboxFor(stack, buyer)).filter((message) => /entregue/i.test(message.subject)).length, { message: 'delivery e-mail' }).toBe(1);
    expect(await shipped()).toHaveLength(1);
    expect(await inboxFor(stack, buyer)).toHaveLength(3); // confirmation + shipped + delivered
  });

  test('a store that turned shipment e-mails off sends none, while other stores still do', async ({ provision, stack }) => {
    const quiet = await provision({ products: PRODUCTS, storeName: 'Loja Silenciosa' });
    await quiet.api.patch(`/stores/${quiet.store.id}`, { notifyBuyersOnShipment: false });
    // Same tenant, a second store that keeps the default (notify): its e-mail is the sentinel that all earlier mail was sent
    const chatty = await provisionStore(stack, { user: quiet.user, tenantId: quiet.tenantId, products: PRODUCTS, storeName: 'Loja Falante' });

    const quietBuyer = `quieto-${uniqueSuffix()}@e2e.test`;
    const chattyBuyer = `falante-${uniqueSuffix()}@e2e.test`;
    const first = await paidOrderWithShipment(stack, quiet, quietBuyer, { carrier: 'Jadlog', trackingCode: '10001112220001' });
    await patchShipment(quiet, first.orderId, first.shipmentId, { status: 'posted' });
    const second = await paidOrderWithShipment(stack, chatty, chattyBuyer, { carrier: 'Jadlog', trackingCode: '10003334440002' });
    await patchShipment(chatty, second.orderId, second.shipmentId, { status: 'posted' });

    await expect.poll(async () => (await inboxFor(stack, chattyBuyer)).filter((message) => /enviado/i.test(message.subject)).length).toBe(1);
    expect((await inboxFor(stack, quietBuyer)).filter((message) => /enviado/i.test(message.subject))).toEqual([]);
  });

  test('a failed delivery e-mails the buyer too', async ({ provision, stack }) => {
    const shop = await provision({ products: PRODUCTS, storeName: 'Loja Correio' });
    const buyer = `comprador-${uniqueSuffix()}@e2e.test`;
    const { orderId, shipmentId } = await paidOrderWithShipment(stack, shop, buyer, { carrier: 'Correios', trackingCode: 'AA123456789BR' });
    await patchShipment(shop, orderId, shipmentId, { status: 'posted' });
    await patchShipment(shop, orderId, shipmentId, { status: 'failed' });
    await expect.poll(async () => (await inboxFor(stack, buyer)).filter((message) => /problema/i.test(message.subject)).length).toBe(1);
  });
});
