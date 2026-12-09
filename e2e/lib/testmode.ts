import { ApiClient } from './api.js';
import type { OrderDetail, ProvisionedStore } from './platform.js';
import type { StackState } from './state.js';

/** The public profile of a store (what the storefront reads). */
export const publicStore = (state: Pick<StackState, 'urls'>, slug: string) =>
  new ApiClient(state.urls.api).get<{ slug: string; name: string; testMode: boolean }>(`/public/stores/${slug}`, { anonymous: true });

/** The buyer's tracking page data, by private token. */
export const publicOrder = (state: Pick<StackState, 'urls'>, token: string) =>
  new ApiClient(state.urls.api).get<{ reference: string; isTest: boolean; status: string }>(`/public/orders/${token}`, { anonymous: true });

export interface Summary {
  orders: { byStatus: Record<'pending_payment' | 'paid' | 'in_fulfillment' | 'completed' | 'cancelled', number>; awaitingShipment: number; testOrders: number };
  revenue: { todayCents: number; monthCents: number; previousMonthCents: number };
}

export const dashboardSummary = (shop: ProvisionedStore) => shop.api.get<Summary>('/dashboard/summary');

export interface CredentialStatus {
  configured: boolean;
  provider: string;
  mode: 'test' | 'live' | null;
}

export const credentialStatus = (shop: ProvisionedStore) => shop.api.get<CredentialStatus>(`/stores/${shop.store.id}/payment-credentials/pagarme`);

/** An order made by staff (the dashboard's "new order"): always live, whatever the store's mode. */
export async function createStaffOrder(shop: ProvisionedStore, quantity = 1): Promise<OrderDetail> {
  const customer = await shop.api.post<{ id: string }>('/customers', { name: 'Cliente de balcão' });
  return shop.api.post<OrderDetail>('/orders', { storeId: shop.store.id, customerId: customer.id, items: [{ productId: shop.products[0]!.id, quantity }] });
}

/** First line of the buyer e-mail notice of a test order (API: "Este é um pedido de TESTE: ..."). */
export const TEST_EMAIL_NOTICE = 'Este é um pedido de TESTE: a loja está em modo de teste e nenhum pagamento real foi cobrado.';
