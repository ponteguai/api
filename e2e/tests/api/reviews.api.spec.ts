import { ApiClient } from '../../lib/api.js';
import { getOrder, listOrders, placeOrder, provisionStore, uniqueSuffix, type ProvisionedStore } from '../../lib/platform.js';
import type { StackState } from '../../lib/state.js';
import { expect, test } from '../fixtures/api.js';

const PRODUCTS = [{ name: 'Carregador Turbo', priceCents: 8990 }];

interface Form {
  store: { name: string; slug: string };
  reference: string;
  canReview: boolean;
  review: { rating: number; comment: string | null; updatedAt: string } | null;
}

const anonymous = (stack: StackState) => new ApiClient(stack.urls.api);
const getForm = (stack: StackState, token: string) => anonymous(stack).get<Form>(`/public/orders/${token}/review`, { anonymous: true });
const rate = (stack: StackState, token: string, body: unknown) => anonymous(stack).post<Form>(`/public/orders/${token}/review`, body, { anonymous: true });

/** A paid order with one shipment; returns the buyer's tracking token and what the owner needs to deliver it. */
async function orderWithShipment(stack: StackState, shop: ProvisionedStore) {
  const placed = await placeOrder(stack, shop.slug, [{ productId: shop.products[0]!.id, quantity: 1 }], { email: `comprador-${uniqueSuffix()}@e2e.test`, name: 'Maria Compradora' });
  const summary = (await listOrders(shop.api)).find((order) => order.id.slice(0, 8).toUpperCase() === placed.reference)!;
  await shop.api.post(`/orders/${summary.id}/mark-paid`);
  const detail = await getOrder(shop.api, summary.id);
  await shop.api.post(`/orders/${detail.id}/shipments`, { items: [{ orderItemId: detail.items[0]!.id, quantity: 1 }], carrier: 'Correios', trackingCode: 'AA123456789BR' });
  const [shipment] = (await getOrder(shop.api, detail.id)).shipments;
  const deliver = async () => {
    await shop.api.patch(`/orders/${detail.id}/shipments/${shipment!.id}`, { status: 'posted' });
    return shop.api.patch(`/orders/${detail.id}/shipments/${shipment!.id}`, { status: 'delivered' });
  };
  return { token: placed.token, reference: placed.reference, orderId: detail.id, deliver };
}

test.describe('order reviews', () => {
  test('the buyer can rate only after the delivery, rating again replaces the review, and the owner reads it', async ({ provision, stack }) => {
    const shop = await provision({ products: PRODUCTS, storeName: 'Loja Avaliada' });
    const { token, reference, orderId, deliver } = await orderWithShipment(stack, shop);

    const before = await getForm(stack, token);
    expect(before).toMatchObject({ store: { name: 'Loja Avaliada', slug: shop.slug }, reference, canReview: false, review: null });
    await expect(rate(stack, token, { rating: 5 })).rejects.toMatchObject({ status: 422 });

    await deliver();
    expect((await getForm(stack, token)).canReview).toBe(true);
    const first = await rate(stack, token, { rating: 4, comment: '  Chegou rápido!  ' });
    expect(first.review).toMatchObject({ rating: 4, comment: 'Chegou rápido!' });
    const second = await rate(stack, token, { rating: 5, comment: null });
    expect(second.review).toMatchObject({ rating: 5, comment: null });
    expect((await getForm(stack, token)).review?.rating).toBe(5);

    // What the owner sees: one review for the order, with the buyer's name, and the numbers
    const list = await shop.api.get<{ orderId: string; reference: string; buyerName: string | null; rating: number; comment: string | null; storeName: string }[]>(`/reviews?storeId=${shop.store.id}`);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ orderId, reference, buyerName: 'Maria Compradora', rating: 5, comment: null, storeName: 'Loja Avaliada' });
    expect(await shop.api.get<unknown[]>(`/reviews?orderId=${orderId}`)).toHaveLength(1);
    expect(await shop.api.get<unknown[]>(`/reviews?storeId=${shop.store.id}&rating=3`)).toHaveLength(0);
    expect(await shop.api.get(`/reviews/summary?storeId=${shop.store.id}`)).toEqual({ count: 1, average: 5, distribution: { '1': 0, '2': 0, '3': 0, '4': 0, '5': 1 } });
  });

  test('refuses an invalid rating or comment, and an unknown token or review code', async ({ provision, stack }) => {
    const shop = await provision({ products: PRODUCTS, storeName: 'Loja Rigorosa' });
    const { token, deliver } = await orderWithShipment(stack, shop);
    await deliver();
    for (const body of [{ rating: 0 }, { rating: 6 }, { rating: 4.5 }, { rating: '5' }, {}, { rating: 5, comment: 'x'.repeat(1001) }, { rating: 5, extra: true }]) {
      await expect(rate(stack, token, body), JSON.stringify(body).slice(0, 40)).rejects.toMatchObject({ status: 400 });
    }
    expect((await getForm(stack, token)).review).toBeNull();

    await expect(getForm(stack, 'x'.repeat(43))).rejects.toMatchObject({ status: 404 });
    await expect(anonymous(stack).get('/public/reviews/not-a-code', { anonymous: true })).rejects.toMatchObject({ status: 404 });
    await expect(anonymous(stack).post(`/public/reviews/${'00000000-0000-4000-8000-000000000000'}.${'A'.repeat(22)}`, { rating: 5 }, { anonymous: true })).rejects.toMatchObject({ status: 404 });
  });

  test('a cancelled order cannot be rated, and reviews stay inside their tenant', async ({ provision, stack }) => {
    const shop = await provision({ products: PRODUCTS, storeName: 'Loja Cancelada' });
    const { token, orderId } = await orderWithShipment(stack, shop);
    await shop.api.post(`/orders/${orderId}/cancel`).catch(() => undefined);
    expect((await getForm(stack, token)).canReview).toBe(false);

    const delivered = await orderWithShipment(stack, shop);
    await delivered.deliver();
    await rate(stack, delivered.token, { rating: 1, comment: 'Segredo' });
    const other = await provisionStore(stack, { products: PRODUCTS, storeName: 'Outra Loja' });
    expect(await other.api.get<unknown[]>('/reviews')).toHaveLength(0);
    expect(await other.api.get(`/reviews/summary`)).toMatchObject({ count: 0, average: null });
  });

  test('the review switches are store settings: e-mail on and WhatsApp off by default', async ({ provision }) => {
    const shop = await provision({ products: PRODUCTS, storeName: 'Loja Interruptores' });
    const before = await shop.api.get<{ notifyBuyersReviewEmail: boolean; notifyBuyersReviewWhatsapp: boolean }>(`/stores/${shop.store.id}`);
    expect([before.notifyBuyersReviewEmail, before.notifyBuyersReviewWhatsapp]).toEqual([true, false]);
    const after = await shop.api.patch<typeof before>(`/stores/${shop.store.id}`, { notifyBuyersReviewEmail: false, notifyBuyersReviewWhatsapp: true });
    expect([after.notifyBuyersReviewEmail, after.notifyBuyersReviewWhatsapp]).toEqual([false, true]);
  });
});
