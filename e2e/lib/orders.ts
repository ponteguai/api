import { getOrder, listOrders, placeOrder, uniqueSuffix, type OrderDetail, type OrderResult, type ProvisionedStore } from './platform.js';
import type { StackState } from './state.js';

export interface PlacedOrder {
  order: OrderDetail;
  placed: OrderResult;
  buyerEmail: string;
}

/** An order of the shop's first product through the public checkout, optionally marked paid by hand (no gateway involved). */
export async function placeOrderFor(state: StackState, shop: ProvisionedStore, options: { quantity?: number; paid?: boolean; buyerEmail?: string } = {}): Promise<PlacedOrder> {
  const buyerEmail = options.buyerEmail ?? `comprador-${uniqueSuffix()}@e2e.test`;
  const placed = await placeOrder(state, shop.slug, [{ productId: shop.products[0]!.id, quantity: options.quantity ?? 1 }], { email: buyerEmail, name: 'Maria Compradora' });
  const summary = (await listOrders(shop.api)).find((candidate) => candidate.id.slice(0, 8).toUpperCase() === placed.reference)!;
  if (options.paid ?? true) await shop.api.post(`/orders/${summary.id}/mark-paid`);
  return { order: await getOrder(shop.api, summary.id), placed, buyerEmail };
}
