import type { Store, Tenant } from '../domain/tenancy';
import type { PaymentsMode } from '../../payments/domain/gateway-credentials';

export interface TenantRepository {
  insert(tenant: Tenant): Promise<void>;
  findName(id: string): Promise<string | null>;
  /** Whether AI clients may act for the tenant (opt-in, off by default); null when the tenant is not visible to the caller. */
  findAiAccess(id: string): Promise<{ enabled: boolean; updatedAt: Date | null } | null>;
  setAiAccess(id: string, enabled: boolean, now: Date): Promise<void>;
}

export interface StoreRepository {
  /** Throws ConflictError when the slug is taken (now or in the past) by any tenant. */
  insert(store: Store): Promise<void>;
  list(): Promise<Store[]>;
  findById(id: string): Promise<Store | null>;
  /** Persists name/slug changes; a changed slug keeps the old one reserved so old links can redirect. */
  update(store: Store): Promise<void>;
  /** Mode of each store's payment gateway credentials (`test` / `live`); stores without credentials are `none`. */
  paymentsModes(storeIds: readonly string[]): Promise<Map<string, PaymentsMode>>;
  /** The store has a custom domain (any status). A store with a custom domain cannot also have an external frontend. */
  hasDomains(storeId: string): Promise<boolean>;
}

export const TENANT_REPOSITORY = Symbol('TenantRepository');
export const STORE_REPOSITORY = Symbol('StoreRepository');
