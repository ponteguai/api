import type { StoreSettings } from '../../tenancy/domain/store-settings';
import type { PaymentsMode } from '../../payments/domain/gateway-credentials';
import type { DnsInstruction, DomainProviderName, DomainStatus, StoreDomain } from '../domain/store-domain';

export interface ProvisionResult {
  providerId: string | null;
  status: DomainStatus;
  dnsInstructions: DnsInstruction[];
  /** Sanitized explanation while the domain is pending or failed; null when active. */
  statusReason: string | null;
}

export interface DomainProvisioner {
  readonly provider: DomainProviderName;
  /** Idempotent: registering a hostname the provider already holds for us returns its current state. */
  register(hostname: string): Promise<ProvisionResult>;
  /** Re-reads (and, when the provider needs it, re-triggers) the verification; re-registers a hostname the provider lost. */
  check(domain: { hostname: string; providerId: string | null }): Promise<ProvisionResult>;
  /** Idempotent: a hostname the provider does not have is already removed. */
  remove(domain: { hostname: string; providerId: string | null }): Promise<'removed'>;
}

export interface StoreDomainRepository {
  /** Throws ConflictError when the hostname is registered (by any tenant) and NotFoundError when the store does not exist. */
  insert(domain: StoreDomain): Promise<void>;
  update(domain: StoreDomain): Promise<void>;
  findById(storeId: string, id: string): Promise<StoreDomain | null>;
  listForStore(storeId: string): Promise<StoreDomain[]>;
  /** The origins the store allows for its own frontend (empty: the store is served by the storefront). */
  externalFrontendUrl(storeId: string): Promise<string | null>;
  delete(id: string): Promise<void>;
}

export interface ResolvedStore {
  tenantId: string;
  storeId: string;
  /** The store's current slug. */
  slug: string;
  name: string;
  status: 'active' | 'suspended';
  /** Active custom hostname, if the store has one. */
  customHostname: string | null;
  /** Public profile, contact and the extra browser origins the store allows. */
  settings: StoreSettings;
  /** Mode of the store's payment gateway credentials. Filled only by `findBySlug` (the profile needs it; host resolution is hot and does not). */
  paymentsMode?: PaymentsMode;
  /** The store's custom design as stored (not trusted: parse before use). */
  theme?: unknown;
}

/** Cross-tenant lookups for public traffic. Must be called in the system scope. */
export interface StorefrontDirectory {
  findByHostname(hostname: string): Promise<ResolvedStore | null>;
  /** Matches the current slug or a former one; `matchedSlug` tells which was asked for. */
  findBySlug(slug: string): Promise<(ResolvedStore & { matchedSlug: string }) | null>;
  /** The store that lists this exact origin (`https://shop.example.com`) in its allowed origins. */
  findByAllowedOrigin(origin: string): Promise<ResolvedStore | null>;
}

export const STORE_DOMAIN_REPOSITORY = Symbol('StoreDomainRepository');
export const DOMAIN_PROVISIONER = Symbol('DomainProvisioner');
export const STOREFRONT_DIRECTORY = Symbol('StorefrontDirectory');
