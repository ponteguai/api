import type { Order, OrderStatus } from '../domain/order';

export interface OrderSummary {
  id: string;
  storeId: string;
  storeName: string;
  customerId: string;
  customerName: string;
  status: OrderStatus;
  totalCents: number;
  /** Money returned to the buyer so far (succeeded refunds). */
  refundedCents: number;
  /** When the payment was confirmed (webhook or marked by staff); null while unpaid. */
  paidAt: Date | null;
  /** A test order (placed while the store used a sandbox gateway key): not counted as revenue. */
  isTest: boolean;
  createdAt: Date;
}

/** `all` (default) lists everything; `exclude` hides test orders; `only` lists just them. */
export type TestOrderFilter = 'all' | 'exclude' | 'only';

export interface OrderListFilter {
  status?: OrderStatus;
  storeId?: string;
  customerId?: string;
  /** Test-order visibility; omitted means all. */
  test?: Exclude<TestOrderFilter, 'all'>;
  /** Matches the order reference (first characters of its id) or the customer name. */
  search?: string;
  /** Orders with at least one payment in this status (`pending`, `paid`, `failed`, `canceled`, `refunded`, `partially_refunded`). */
  paymentStatus?: string;
  /** Created at or after / before this moment. */
  from?: Date;
  to?: Date;
  limit: number;
  offset: number;
}

/** Where an order came from: a storefront checkout, the WhatsApp agent, a quote approved from a custom request, or staff. */
export interface OrderOrigin {
  source: 'storefront' | 'agent' | 'quote' | 'manual';
  /** The WhatsApp conversation it came out of, when there is one. */
  conversationId?: string | null;
}

export interface OrderRepository {
  /** Throws ValidationError when the store or customer does not exist for the tenant. `origin` is kept for the analytics. */
  insert(order: Order, origin?: OrderOrigin): Promise<void>;
  /** `forUpdate` locks the order row for the rest of the transaction, serializing concurrent changes. */
  findById(id: string, options?: { forUpdate?: boolean }): Promise<Order | null>;
  save(order: Order): Promise<void>;
  list(filter: OrderListFilter): Promise<OrderSummary[]>;
  /** Rows matching the filter, ignoring paging. */
  count(filter: Omit<OrderListFilter, 'limit' | 'offset'>): Promise<number>;
  /** Names and contact of the buyer and the store, for detail screens. */
  findParties(
    customerId: string,
    storeId: string,
  ): Promise<{
    customer: { id: string; name: string; phone: string | null; email: string | null; kind: 'retail' | 'wholesale' } | null;
    store: { id: string; name: string; slug: string } | null;
  }>;
  /** Most recent orders of a customer, newest first. */
  listByCustomer(customerId: string, limit: number): Promise<Order[]>;
}

export interface ProductPricing {
  id: string;
  name: string;
  retailPriceCents: number;
  wholesalePriceCents: number | null;
  active: boolean;
}

/** Read-only view of other modules' data that ordering depends on. */
export interface OrderingCatalog {
  findProducts(ids: string[]): Promise<ProductPricing[]>;
  findCustomerKind(customerId: string): Promise<'retail' | 'wholesale' | null>;
}

export const ORDER_REPOSITORY = Symbol('OrderRepository');
export const ORDERING_CATALOG = Symbol('OrderingCatalog');
