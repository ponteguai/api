import type { CatalogFacets } from '../../catalog/domain/product';
import type { CatalogEntry } from '../domain/cart';

/** Narrows the published products: search on name or brand, brand (case-insensitive), every tag. */
export interface PublishedFilter {
  search?: string;
  brand?: string;
  tags?: string[];
}

export interface StoreProductRecord {
  tenantId: string;
  storeId: string;
  productId: string;
  /** Store-specific price; null means "use the product's retail price". */
  priceCents: number | null;
  position: number;
  visible: boolean;
  now: Date;
}

export interface AdminStoreProduct {
  productId: string;
  sku: string;
  name: string;
  productActive: boolean;
  visible: boolean;
  priceCents: number | null;
  effectivePriceCents: number;
  position: number;
}

export interface StoreCatalogRepository {
  /** Only visible products that are active in the catalog. */
  listPublished(storeId: string, page: PublishedFilter & { limit: number; offset: number }): Promise<CatalogEntry[]>;
  /** Published products matching the filter, ignoring paging. */
  countPublished(storeId: string, filter: PublishedFilter): Promise<number>;
  /** Brands and tags of the published products. */
  facetsPublished(storeId: string): Promise<CatalogFacets>;
  findPublished(storeId: string, productIds: string[]): Promise<CatalogEntry[]>;
  find(storeId: string, productId: string): Promise<StoreProductRecord | null>;
  /** Throws NotFoundError when the store or the product does not exist for the tenant. */
  upsert(record: StoreProductRecord): Promise<void>;
  remove(storeId: string, productId: string): Promise<boolean>;
  listForStore(storeId: string): Promise<AdminStoreProduct[]>;
}

export interface OrderAccessRepository {
  setTokenHash(orderId: string, tokenHash: string): Promise<void>;
  /** System scope: customers arrive with a token before the tenant is known. */
  findByTokenHash(tokenHash: string): Promise<{ orderId: string; tenantId: string } | null>;
  /** Serializes concurrent checkouts that share an idempotency key (held until the transaction ends). */
  lockCheckout(storeId: string, key: string): Promise<void>;
  findCheckout(storeId: string, key: string): Promise<{ orderId: string; tokenCiphertext: string } | null>;
  insertCheckout(record: {
    tenantId: string;
    storeId: string;
    key: string;
    orderId: string;
    tokenCiphertext: string;
    now: Date;
  }): Promise<void>;
}

export const STORE_CATALOG_REPOSITORY = Symbol('StoreCatalogRepository');
export const ORDER_ACCESS_REPOSITORY = Symbol('OrderAccessRepository');
export const CHECKOUT_NOTIFIER = Symbol('CheckoutNotifier');

/** Tells the buyer and the store team about a new online order. Fire and forget: it never rejects. */
export interface CheckoutNotifier {
  orderPlaced(info: {
    tenantId: string;
    storeName: string;
    /** The store's contact: where the buyer's replies to the confirmation e-mail should go. */
    storeContactEmail: string | null;
    /** The store's own frontend, when it has one: the confirmation e-mail links to it. */
    storeUrl: string | null;
    storeId: string;
    /** The store sends a WhatsApp message when an order is received. */
    notifyWhatsapp: boolean;
    reference: string;
    customer: { name: string; email: string | null; phone: string | null };
    items: { description: string; quantity: number; unitPriceCents: number }[];
    totalCents: number;
    checkoutUrl: string | null;
    /** The store has a payment gateway. Without one (false) the team arranges the payment with the buyer. */
    onlinePayments: boolean;
    /** The store is in test mode: the buyer should be told no real payment happens. */
    test: boolean;
  }): Promise<void>;
}
