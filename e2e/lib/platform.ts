import { randomBytes } from 'node:crypto';
import { ApiClient } from './api.js';
import { mintSessionToken, signWebhook } from './jwt.js';
import type { StackState } from './state.js';

export interface Store {
  id: string;
  tenantId: string;
  name: string;
  slug: string;
  status: string;
}

export interface Product {
  id: string;
  sku: string;
  name: string;
  retailPriceCents: number;
}

export interface TestUser {
  clerkUserId: string;
  email: string;
  token: string;
  client: ApiClient;
}

export interface ProductSeed {
  name: string;
  priceCents: number;
  description?: string;
  imageUrls?: string[];
  sku?: string;
}

export const uniqueSuffix = (): string => randomBytes(4).toString('hex');

type AuthState = Pick<StackState, 'auth' | 'urls'>;

/** Creates a user the way Clerk's `user.created` webhook would, then returns an authenticated API client for it. */
export async function createUser(state: AuthState, label = 'user', options: { clerkUserId?: string; firstName?: string } = {}): Promise<TestUser> {
  const suffix = uniqueSuffix();
  const clerkUserId = options.clerkUserId ?? `user_${label}_${suffix}`.replace(/[^A-Za-z0-9_]/g, '');
  const email = `${label}-${suffix}@e2e.test`.toLowerCase();
  const body = JSON.stringify({
    type: 'user.created',
    data: {
      id: clerkUserId,
      email_addresses: [{ id: `idn_${suffix}`, email_address: email, verification: { status: 'verified' } }],
      primary_email_address_id: `idn_${suffix}`,
      first_name: options.firstName ?? 'E2E',
      last_name: label,
    },
  });
  const messageId = `msg_${suffix}`;
  const headers = signWebhook(state.auth.webhookSecret, messageId, body);
  const anonymous = new ApiClient(state.urls.api);
  await anonymous.post('/webhooks/clerk', body, {
    anonymous: true,
    headers: { 'svix-id': headers.id, 'svix-timestamp': headers.timestamp, 'svix-signature': headers.signature },
  });
  return userFor(state, clerkUserId, email);
}

/** A client authenticated as an existing Clerk user id (tokens are minted locally). */
export function userFor(state: AuthState, clerkUserId: string, email = ''): TestUser {
  const token = mintSessionToken(state.auth.privateKeyPem, clerkUserId, { authorizedParty: state.auth.authorizedParty });
  return { clerkUserId, email, token, client: new ApiClient(state.urls.api, token) };
}

/** `live` saves a `sk_live_` Pagar.me key, `test` a `sk_test_` one (the store is then in test mode: its orders are test orders). */
export type PaymentsMode = 'live' | 'test';

/** Basic-auth credentials of the store's Pagar.me webhook (shown once, when the credentials were saved). */
export interface GatewayAccess {
  username: string;
  password: string;
}

export interface ProvisionedStore {
  user: TestUser;
  /** Client already scoped to the new tenant. */
  api: ApiClient;
  tenantId: string;
  store: Store;
  slug: string;
  products: Product[];
  /** Webhook credentials, when the store was provisioned with `paymentsMode`; otherwise null (no gateway: orders are live and unpaid). */
  gateway: GatewayAccess | null;
}

export interface ProvisionOptions {
  label?: string;
  storeName?: string;
  slug?: string;
  products?: ProductSeed[];
  /** Store settings applied right after creation. */
  settings?: Record<string, unknown>;
  user?: TestUser;
  tenantId?: string;
  /**
   * Connects the fake Pagar.me to the store with a live-shaped (`'live'`) or a sandbox (`'test'`) key. Omitted: no gateway
   * credentials at all (`paymentsMode: none`; checkouts get no payment link, orders are live). Specs that need a gateway
   * and no test mode pass `'live'`; only the test-mode specs pass `'test'`.
   */
  paymentsMode?: PaymentsMode;
}

type ProvisionState = AuthState & { pagarme?: StackState['pagarme'] };

/** The fake Pagar.me secret key of a mode (see `StackState['pagarme']`). */
export function pagarmeKey(state: { pagarme: StackState['pagarme'] }, mode: PaymentsMode): string {
  return mode === 'test' ? state.pagarme.testSecretKey : state.pagarme.secretKey;
}

/** A tenant, a store and published products, all created through the public HTTP API (nothing is written to SQL). */
export async function provisionStore(state: ProvisionState, options: ProvisionOptions = {}): Promise<ProvisionedStore> {
  const suffix = uniqueSuffix();
  const user = options.user ?? (await createUser(state, options.label ?? 'owner'));
  let tenantId = options.tenantId;
  if (!tenantId) {
    const tenant = await user.client.post<{ id: string }>('/onboarding/tenants', { name: `E2E ${suffix}` });
    tenantId = tenant.id;
  }
  const api = user.client.withTenant(tenantId);
  const slug = options.slug ?? `e2e-${suffix}`;
  const store = await api.post<Store>('/stores', { name: options.storeName ?? `Loja ${suffix}`, slug });
  if (options.settings) await api.patch(`/stores/${store.id}`, options.settings);

  const products = await mapLimit(options.products ?? [], 8, async (seed, index) => {
    const product = await api.post<Product>('/products', {
      sku: seed.sku ?? `SKU-${suffix}-${String(index + 1).padStart(3, '0')}`.toUpperCase(),
      name: seed.name,
      description: seed.description,
      retailPriceCents: seed.priceCents,
      imageUrls: seed.imageUrls ?? [],
    });
    await api.put(`/stores/${store.id}/products/${product.id}`, { visible: true, position: index });
    return product;
  });
  let gateway: GatewayAccess | null = null;
  if (options.paymentsMode) {
    if (!state.pagarme) throw new Error('provision({ paymentsMode }) needs the stack state (the fake Pagar.me keys)');
    const saved = await enablePayments(api, store.id, pagarmeKey({ pagarme: state.pagarme }, options.paymentsMode));
    gateway = { username: saved.webhookUsername, password: saved.webhookPassword };
  }
  return { user, api, tenantId, store, slug, products, gateway };
}

/** Runs `work` over `items` with at most `limit` in flight, keeping the order of the results. */
export async function mapLimit<T, R>(items: readonly T[], limit: number, work: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await work(items[index]!, index);
      }
    }),
  );
  return results;
}

export interface OrderResult {
  reference: string;
  token: string;
  status: string;
  isTest: boolean;
  totalCents: number;
  checkoutUrl: string | null;
  paymentIssue: string | null;
}

/** Staff-side helpers over the dashboard endpoints (same calls the dashboard makes). */
export interface OrderDetail {
  refundedCents: number;
  id: string;
  status: string;
  isTest: boolean;
  totalCents: number;
  items: { id: string; description: string; quantity: number; unitPriceCents: number }[];
  shipments: { id: string; trackingCode: string | null; carrier: string | null; status: string }[];
  shippingAddress: Record<string, string | null> | null;
  customer: { name: string; email: string | null; phone: string | null } | null;
}

export interface OrderSummary {
  id: string;
  storeId: string;
  status: string;
  totalCents: number;
  customerName: string;
  isTest: boolean;
}

export const listOrders = (api: ApiClient, query = '') => api.get<OrderSummary[]>(`/orders${query}`);

export const getOrder = (api: ApiClient, orderId: string) => api.get<OrderDetail>(`/orders/${orderId}`);

/** Saves a (fake) Pagar.me key for the store so checkouts get a payment link. */
export interface PaymentCredentialsSaved {
  mode: 'test' | 'live';
  webhookUsername: string;
  webhookPassword: string;
  webhookUrl: string | null;
}

export const enablePayments = (api: ApiClient, storeId: string, secretKey: string) =>
  api.put<PaymentCredentialsSaved>(`/stores/${storeId}/payment-credentials/pagarme`, { secretKey, publicKey: 'pk_test_e2e_not_a_real_key' });

export const BR_ADDRESS = {
  recipientName: 'Maria da Silva',
  postalCode: '01310100',
  street: 'Avenida Paulista',
  number: '1578',
  complement: 'Apto 42',
  neighborhood: 'Bela Vista',
  city: 'São Paulo',
  state: 'SP',
};

/** Places an order through the public checkout endpoint (what the storefront does from the browser). */
export async function placeOrder(
  state: AuthState,
  slug: string,
  items: { productId: string; quantity: number }[],
  options: { name?: string; email?: string; idempotencyKey?: string } = {},
): Promise<OrderResult> {
  const anonymous = new ApiClient(state.urls.api);
  return anonymous.post<OrderResult>(
    `/public/stores/${slug}/checkout`,
    {
      items,
      customer: { name: options.name ?? 'Maria da Silva', email: options.email ?? `buyer-${uniqueSuffix()}@e2e.test` },
      shippingAddress: BR_ADDRESS,
    },
    { anonymous: true, headers: options.idempotencyKey ? { 'idempotency-key': options.idempotencyKey } : {} },
  );
}
