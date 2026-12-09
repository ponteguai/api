import { randomUUID } from 'node:crypto';
import { ApiClient } from './api.js';
import { enablePayments, getOrder, listOrders, pagarmeKey, placeOrder, uniqueSuffix, type GatewayAccess, type OrderDetail, type OrderResult, type PaymentsMode, type ProvisionedStore } from './platform.js';
import type { StackState } from './state.js';

export type { GatewayAccess };

export type RefundMode = 'sync' | 'pending' | 'reject' | 'error';

/**
 * Saves a (fake) Pagar.me key for the store and keeps the webhook credentials the API generated. The key is live-shaped by
 * default; `'test'` saves the sandbox key, which also (re)switches an existing store into test mode.
 */
export async function connectGateway(state: StackState, shop: ProvisionedStore, mode: PaymentsMode = 'live'): Promise<GatewayAccess> {
  const saved = await enablePayments(shop.api, shop.store.id, pagarmeKey(state, mode));
  return { username: saved.webhookUsername, password: saved.webhookPassword };
}

export interface ProviderPayment {
  providerOrderId: string;
  chargeId: string;
}

const fakeCall = async <T>(state: StackState, path: string, body?: unknown, method = 'POST'): Promise<T> => {
  const response = await fetch(`${state.urls.pagarme}${path}`, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  if (!response.ok) throw new Error(`fake Pagar.me ${method} ${path} -> ${response.status} ${await response.text()}`);
  return (await response.json()) as T;
};

/** Posts a Pagar.me webhook to the API the way the gateway does: Basic auth of the store, event envelope with an id. */
export async function postPagarmeWebhook(state: StackState, shop: ProvisionedStore, access: GatewayAccess, type: string, data: unknown, eventId = `hook_${randomUUID()}`): Promise<{ status: number; body: { received?: boolean; handled?: boolean } }> {
  const response = await new ApiClient(state.urls.api).raw('POST', `/webhooks/pagarme/${shop.store.id}`, {
    anonymous: true,
    headers: { authorization: `Basic ${Buffer.from(`${access.username}:${access.password}`).toString('base64')}` },
    body: { id: eventId, type, data },
  });
  return { status: response.status, body: (await response.json()) as { received?: boolean; handled?: boolean } };
}

/**
 * Pays an order "through the gateway": registers it as a paid order at the fake Pagar.me (with the charge's payment method and
 * how its refunds will behave) and sends the API the `order.paid` webhook, which re-reads the order from the fake and marks it paid.
 */
export async function payThroughGateway(
  state: StackState,
  shop: ProvisionedStore,
  access: GatewayAccess,
  order: { id: string; totalCents: number },
  options: { method?: 'credit_card' | 'pix' | 'boleto'; refundMode?: RefundMode } = {},
): Promise<ProviderPayment> {
  const registered = await fakeCall<{ id: string; chargeId: string }>(state, '/__orders', {
    code: order.id,
    amountCents: order.totalCents,
    method: options.method ?? 'credit_card',
    refundMode: options.refundMode ?? 'sync',
  });
  const hook = await postPagarmeWebhook(state, shop, access, 'order.paid', { id: registered.id });
  if (hook.status !== 200 || !hook.body.handled) throw new Error(`the order.paid webhook was not handled: ${JSON.stringify(hook)}`);
  return { providerOrderId: registered.id, chargeId: registered.chargeId };
}

/** Money returned at the gateway (pending refunds that finally went through, or a refund made in its dashboard). */
export const settleAtGateway = (state: StackState, providerOrderId: string, cents?: number) =>
  fakeCall<{ canceledCents: number; pendingCents: number }>(state, `/__orders/${providerOrderId}/settle`, cents === undefined ? {} : { cents });

export const providerOrderAtGateway = (state: StackState, providerOrderId: string) =>
  fakeCall<{ canceledCents: number; pendingCents: number; amountCents: number }>(state, `/__orders/${providerOrderId}`, undefined, 'GET');

export interface RefundCall {
  chargeId: string;
  amountCents: number;
  reason: string | null;
  answered: string;
}

/** DELETE /charges calls the fake received for one charge, in order. */
export async function refundCallsFor(state: StackState, chargeId: string): Promise<RefundCall[]> {
  const all = (await (await fetch(`${state.urls.pagarme}/__refund-calls`)).json()) as RefundCall[];
  return all.filter((call) => call.chargeId === chargeId);
}

export interface Refund {
  id: string;
  orderId: string;
  amountCents: number;
  reason: string;
  note: string | null;
  status: 'pending' | 'succeeded' | 'failed';
  source: 'gateway' | 'manual' | 'external';
  failureCode: string | null;
  failureMessage: string | null;
  createdAt: string;
}

export interface RefundResponse {
  status: number;
  replayed: boolean;
  body: Refund & { error?: { code: string; message: string; details?: Record<string, unknown> } };
}

/** `POST /orders/:id/refunds` with an Idempotency-Key (a fresh one unless given); never throws on a non-2xx answer. */
export async function requestRefund(api: ApiClient, orderId: string, body: Record<string, unknown>, key = `e2e-${uniqueSuffix()}-${uniqueSuffix()}`): Promise<RefundResponse> {
  const response = await api.raw('POST', `/orders/${orderId}/refunds`, { body: { reason: 'customer_request', ...body }, headers: { 'idempotency-key': key } });
  return { status: response.status, replayed: response.headers.get('idempotent-replayed') === 'true', body: (await response.json()) as RefundResponse['body'] };
}

export interface PaidOrder {
  order: OrderDetail;
  placed: OrderResult;
  buyerEmail: string;
  payment: ProviderPayment;
}

/** An order of one product (default 2 x R$ 100,00 = R$ 200,00), paid through the fake gateway. */
export async function paidOrder(
  state: StackState,
  shop: ProvisionedStore,
  access: GatewayAccess,
  options: { quantity?: number; method?: 'credit_card' | 'pix' | 'boleto'; refundMode?: RefundMode; buyerEmail?: string } = {},
): Promise<PaidOrder> {
  const buyerEmail = options.buyerEmail ?? `comprador-${uniqueSuffix()}@e2e.test`;
  const placed = await placeOrder(state, shop.slug, [{ productId: shop.products[0]!.id, quantity: options.quantity ?? 2 }], { email: buyerEmail, name: 'Maria Compradora' });
  const summary = (await listOrders(shop.api)).find((candidate) => candidate.id.slice(0, 8).toUpperCase() === placed.reference)!;
  const order = await getOrder(shop.api, summary.id);
  const payment = await payThroughGateway(state, shop, access, order, options);
  return { order: await getOrder(shop.api, order.id), placed, buyerEmail, payment };
}
