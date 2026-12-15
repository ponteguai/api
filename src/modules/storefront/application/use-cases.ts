import { randomUUID } from 'node:crypto';
import type { SecretVault } from '../../../shared/application/secret-vault.port';
import type { TenantTransactionRunner } from '../../../shared/application/tenant-transaction-runner.port';
import { BusinessRuleError, GatewayError, NotFoundError, ValidationError } from '../../../shared/domain/errors';
import type { Page } from '../../../shared/domain/pagination';
import { assertCents, assertUuid, isUuid } from '../../../shared/domain/validation';
import { newCustomer } from '../../customers/domain/customer';
import { parseCatalogFilter, type CatalogFacets } from '../../catalog/domain/product';
import type { CustomerRepository } from '../../customers/application/ports';
import type { StorefrontDirectory } from '../../domains/application/ports';
import { Order, type OrderSnapshot } from '../../orders/domain/order';
import type { OrderOrigin, OrderRepository } from '../../orders/application/ports';
import type { CreatePaymentLink } from '../../payments/application/payment-use-cases';
import type { GatewayCredentialRepository, PaymentRepository } from '../../payments/application/ports';
import type { ShipmentEventRepository } from '../../orders/application/shipment-events';
import type { RefundRepository } from '../../payments/application/ports';
import { NO_AUDIT, type AuditLogger } from '../../audit/application/audit';
import { AUDIT_ACTIONS, createdFields, deletedFields, fieldChanges } from '../../audit/domain/audit';
import type { StoreRepository } from '../../tenancy/application/ports';
import { normalizeSlug } from '../../tenancy/domain/slug';
import { tryParseStoreTheme, type StoreTheme } from '../../design/domain/theme';
import { visibleBanners, type PublicBanner } from '../../tenancy/domain/store-banners';
import {
  assertHasContact,
  hashOrderAccessToken,
  isWellFormedOrderToken,
  newOrderAccessToken,
  priceCart,
  type CatalogEntry,
  type CheckoutCustomerInput,
  type PricedLine,
} from '../domain/cart';
import { toPublicOrder, type PublicOrderView } from '../domain/public-order';
import type { AdminStoreProduct, CheckoutNotifier, OrderAccessRepository, StoreCatalogRepository } from './ports';

interface Clock {
  newId: () => string;
  now: () => Date;
}

const defaultClock: Clock = { newId: randomUUID, now: () => new Date() };

/** Binds a stored idempotent-checkout token to its store (also used by `pnpm kek:rewrap`). */
export const checkoutTokenPurpose = (storeId: string): string => `checkout-token:${storeId}`;

const productIdsOf = (items: unknown): string[] =>
  Array.isArray(items)
    ? (items as Array<{ productId?: unknown } | null | undefined>).flatMap((line) => {
        const id = line?.productId;
        return isUuid(id) ? [id] : [];
      })
    : [];

export interface LocatedStore {
  tenantId: string;
  storeId: string;
  slug: string;
  name: string;
  contactEmail: string | null;
  /** The store's own frontend (its first allowed origin), when it has one. */
  externalFrontendUrl: string | null;
  /** The store sends a WhatsApp message when an order is received. */
  notifyWhatsappOnOrder: boolean;
}

/** Finds the store behind a public slug. Anything unknown, malformed or suspended is simply "not found". */
export class StoreLocator {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly directory: StorefrontDirectory,
  ) {}

  async locate(slugInput: unknown): Promise<LocatedStore> {
    let slug: string;
    try {
      slug = normalizeSlug(slugInput);
    } catch {
      throw new NotFoundError('Store');
    }
    const store = await this.runner.runAsSystem(() => this.directory.findBySlug(slug));
    if (!store || store.status !== 'active') throw new NotFoundError('Store');
    return { tenantId: store.tenantId, storeId: store.storeId, slug: store.slug, name: store.name, contactEmail: store.settings.contactEmail, externalFrontendUrl: store.settings.externalFrontendUrl, notifyWhatsappOnOrder: store.settings.notifyBuyersWhatsappOnOrder };
  }
}

export interface PublicStoreProfile {
  slug: string;
  name: string;
  description: string | null;
  logoUrl: string | null;
  primaryColor: string | null;
  contactEmail: string | null;
  contactPhone: string | null;
  /** Active custom hostname: the store's canonical address when it has one. */
  customDomain: string | null;
  /** Set when the requested slug is a former one; callers should redirect to this slug. */
  redirectToSlug: string | null;
  /**
   * The store has its own frontend (its first allowed origin). Storefronts should not render the store: point visitors
   * to this address instead.
   */
  externalFrontendUrl: string | null;
  /** Custom design chosen by the owner (null: the storefront uses its default look). */
  theme: StoreTheme | null;
  /** Banners of the home page, in order: only the ones switched on and inside their schedule right now (often none). */
  banners: PublicBanner[];
  /** The store's payment gateway uses a sandbox key: orders are test orders and no real payment happens. Storefronts should say so. */
  testMode: boolean;
  /**
   * The store has a payment gateway: checkout returns a payment link ("Pagar"). When false, orders are reviewed by the
   * store, which contacts the buyer to arrange the payment: show "Fazer pedido" and then "pedido em verificação".
   */
  onlinePayments: boolean;
}

/** What a storefront needs to present a store. Only public attributes: never the tenant, ids or allowed origins. */
export class GetPublicStore {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly directory: StorefrontDirectory,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async execute(slugInput: unknown): Promise<PublicStoreProfile> {
    let slug: string;
    try {
      slug = normalizeSlug(slugInput);
    } catch {
      throw new NotFoundError('Store');
    }
    const store = await this.runner.runAsSystem(() => this.directory.findBySlug(slug));
    if (!store || store.status !== 'active') throw new NotFoundError('Store');
    const { description, logoUrl, primaryColor, contactEmail, contactPhone } = store.settings;
    return {
      slug: store.slug,
      name: store.name,
      description,
      logoUrl,
      primaryColor,
      contactEmail,
      contactPhone,
      customDomain: store.settings.externalFrontendUrl ? null : store.customHostname,
      redirectToSlug: store.matchedSlug === store.slug ? null : store.slug,
      externalFrontendUrl: store.settings.externalFrontendUrl,
      theme: tryParseStoreTheme(store.theme),
      banners: visibleBanners(store.settings.banners, this.now()),
      testMode: store.paymentsMode === 'test',
      onlinePayments: store.paymentsMode === 'test' || store.paymentsMode === 'live',
    };
  }
}

// ---------------------------------------------------------------- admin: what each store publishes

export interface PublishInput {
  visible?: unknown;
  priceCents?: unknown;
  position?: unknown;
}

export class PublishStoreProduct {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly catalog: StoreCatalogRepository,
    private readonly clock: Clock = defaultClock,
    private readonly audit: AuditLogger = NO_AUDIT,
  ) {}

  async execute(tenantId: string, storeId: string, productId: string, input: PublishInput): Promise<void> {
    assertUuid(storeId, 'storeId');
    assertUuid(productId, 'productId');
    if (input.visible !== undefined && typeof input.visible !== 'boolean') throw new ValidationError('visible must be a boolean');
    if (input.priceCents !== undefined && input.priceCents !== null) assertCents(input.priceCents, 'priceCents');
    if (input.position !== undefined && (!Number.isInteger(input.position) || (input.position as number) < 0 || (input.position as number) > 100_000)) {
      throw new ValidationError('position must be an integer between 0 and 100000');
    }

    await this.runner.run(tenantId, async () => {
      const existing = await this.catalog.find(storeId, productId);
      const entry = {
        tenantId,
        storeId,
        productId,
        visible: (input.visible as boolean | undefined) ?? existing?.visible ?? true,
        priceCents: input.priceCents === undefined ? (existing?.priceCents ?? null) : (input.priceCents as number | null),
        position: (input.position as number | undefined) ?? existing?.position ?? 0,
        now: this.clock.now(),
      };
      await this.catalog.upsert(entry);
      await this.audit.record({
        tenantId,
        storeId,
        action: AUDIT_ACTIONS.storeProductPublished,
        entityType: 'store_product',
        entityId: productId,
        summary: existing ? 'Store product settings changed' : 'Product published in the store',
        changes: existing ? fieldChanges(existing, entry, ['visible', 'priceCents', 'position']) : createdFields(entry, ['productId', 'visible', 'priceCents', 'position']),
      });
    });
  }
}

export class UnpublishStoreProduct {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly catalog: StoreCatalogRepository,
    private readonly audit: AuditLogger = NO_AUDIT,
  ) {}

  async execute(tenantId: string, storeId: string, productId: string): Promise<void> {
    assertUuid(storeId, 'storeId');
    assertUuid(productId, 'productId');
    await this.runner.run(tenantId, async () => {
      const before = await this.catalog.find(storeId, productId);
      const removed = await this.catalog.remove(storeId, productId);
      if (!removed) throw new NotFoundError('Published product', productId);
      await this.audit.record({
        tenantId,
        storeId,
        action: AUDIT_ACTIONS.storeProductUnpublished,
        entityType: 'store_product',
        entityId: productId,
        summary: 'Product removed from the store',
        changes: { productId: { before: productId }, ...(before ? deletedFields(before, ['visible', 'priceCents', 'position']) : {}) },
      });
    });
  }
}

export class ListStoreProducts {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly catalog: StoreCatalogRepository,
  ) {}

  async execute(tenantId: string, storeId: string): Promise<AdminStoreProduct[]> {
    assertUuid(storeId, 'storeId');
    return this.runner.run(tenantId, () => this.catalog.listForStore(storeId));
  }
}

// ---------------------------------------------------------------- public catalog

export interface PublicProduct {
  id: string;
  sku: string;
  name: string;
  description: string | null;
  brand: string | null;
  tags: string[];
  imageUrls: string[];
  priceCents: number;
  currency: 'BRL';
}

const toPublicProduct = (entry: CatalogEntry): PublicProduct => ({
  id: entry.productId,
  sku: entry.sku,
  name: entry.name,
  description: entry.description,
  brand: entry.brand,
  tags: entry.tags,
  imageUrls: entry.imageUrls,
  priceCents: entry.priceCents,
  currency: 'BRL',
});

export class ListPublicProducts {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly locator: StoreLocator,
    private readonly catalog: StoreCatalogRepository,
  ) {}

  async execute(
    slug: string,
    page: { limit?: number; offset?: number; search?: string; brand?: string; tag?: string | string[] } = {},
  ): Promise<Page<PublicProduct>> {
    // Validated before locating the store: a bad filter is a 400 whatever the slug
    const filter = { search: page.search?.trim().slice(0, 100) || undefined, ...parseCatalogFilter({ brand: page.brand, tags: page.tag }) };
    const store = await this.locator.locate(slug);
    const limit = Math.min(Math.max(page.limit ?? 24, 1), 100);
    const offset = Math.max(page.offset ?? 0, 0);
    return this.runner.run(store.tenantId, async () => ({
      items: (await this.catalog.listPublished(store.storeId, { limit, offset, ...filter })).map(toPublicProduct),
      total: await this.catalog.countPublished(store.storeId, filter),
    }));
  }
}

/** Brands and tags of the store's published products, with counts: navigation and filters for store pages. */
export class GetPublicFacets {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly locator: StoreLocator,
    private readonly catalog: StoreCatalogRepository,
  ) {}

  async execute(slug: string): Promise<CatalogFacets> {
    const store = await this.locator.locate(slug);
    return this.runner.run(store.tenantId, () => this.catalog.facetsPublished(store.storeId));
  }
}

export class GetPublicProduct {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly locator: StoreLocator,
    private readonly catalog: StoreCatalogRepository,
  ) {}

  async execute(slug: string, productId: string): Promise<PublicProduct> {
    if (!isUuid(productId)) throw new NotFoundError('Product');
    const store = await this.locator.locate(slug);
    const [entry] = await this.runner.run(store.tenantId, () => this.catalog.findPublished(store.storeId, [productId]));
    if (!entry) throw new NotFoundError('Product', productId);
    return toPublicProduct(entry);
  }
}

export class QuoteCart {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly locator: StoreLocator,
    private readonly catalog: StoreCatalogRepository,
  ) {}

  async execute(slug: string, items: unknown): Promise<{ lines: PricedLine[]; totalCents: number; currency: 'BRL' }> {
    const store = await this.locator.locate(slug);
    const cart = await this.runner.run(store.tenantId, async () => {
      const ids = productIdsOf(items);
      const entries = await this.catalog.findPublished(store.storeId, [...new Set(ids)]);
      return priceCart(items, new Map(entries.map((entry) => [entry.productId, entry])));
    });
    return { ...cart, currency: 'BRL' };
  }
}

// ---------------------------------------------------------------- checkout

export interface CheckoutInput {
  items: unknown;
  customer: CheckoutCustomerInput;
  notes?: unknown;
  /** Optional delivery address (the recipient is often not the buyer). */
  shippingAddress?: unknown;
  idempotencyKey?: string | null;
  /** Where the order comes from; a storefront checkout when omitted. The WhatsApp agent passes its conversation. */
  origin?: OrderOrigin;
}

export interface CheckoutResult {
  reference: string;
  /** Capability token to follow the order; it is shown only to the buyer. */
  token: string;
  status: OrderSnapshot['status'];
  /** A test order: the store was in test mode, so no real payment is expected or charged. */
  isTest: boolean;
  totalCents: number;
  items: { description: string; quantity: number; unitPriceCents: number }[];
  checkoutUrl: string | null;
  /** Why there is no payment link yet; the buyer can retry through the order page. */
  paymentIssue: 'not_available' | 'gateway_error' | null;
  /** The store has a payment gateway. When false there is no payment link: the store contacts the buyer to arrange it. */
  onlinePayments: boolean;
}

export class StorefrontCheckout {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly locator: StoreLocator,
    private readonly catalog: StoreCatalogRepository,
    private readonly customers: CustomerRepository,
    private readonly orders: OrderRepository,
    private readonly access: OrderAccessRepository,
    private readonly vault: SecretVault,
    private readonly paymentLinks: Pick<CreatePaymentLink, 'execute'>,
    private readonly clock: Clock = defaultClock,
    private readonly notifier: CheckoutNotifier | null = null,
    /** Where the store's current payments mode comes from: orders are flagged as test when its gateway key is a sandbox key. */
    private readonly credentials: Pick<GatewayCredentialRepository, 'find'> | null = null,
  ) {}

  async execute(slug: string, input: CheckoutInput): Promise<CheckoutResult> {
    const key = input.idempotencyKey?.trim() || null;
    if (key !== null && (key.length < 8 || key.length > 100)) throw new ValidationError('Idempotency-Key must have 8-100 characters');
    assertHasContact(input.customer);
    const store = await this.locator.locate(slug);

    const placed = await this.runner.run(store.tenantId, async () => {
      // undefined: unknown (no credentials repository wired), so a payment link is attempted as before
      const gateway = this.credentials ? ((await this.credentials.find(store.storeId, 'pagarme')) ?? null) : undefined;
      if (key) {
        await this.access.lockCheckout(store.storeId, key);
        const previous = await this.access.findCheckout(store.storeId, key);
        if (previous) {
          const order = await this.orders.findById(previous.orderId);
          if (order) {
            const token = await this.vault.decrypt(previous.tokenCiphertext, { tenantId: store.tenantId, purpose: checkoutTokenPurpose(store.storeId) });
            return { snapshot: order.toSnapshot(), token, created: false, gateway };
          }
        }
      }

      const ids = productIdsOf(input.items);
      const entries = await this.catalog.findPublished(store.storeId, [...new Set(ids)]);
      const cart = priceCart(input.items, new Map(entries.map((entry) => [entry.productId, entry])));

      const now = this.clock.now();
      // Decided once, from the credentials the store has right now; the order keeps it even if the key changes later
      const isTest = gateway?.mode === 'test';
      const email = typeof input.customer.email === 'string' && input.customer.email.trim() ? input.customer.email.trim().toLowerCase() : null;
      const phone = typeof input.customer.phone === 'string' && input.customer.phone.trim() ? input.customer.phone.trim() : null;
      const draft = newCustomer({ id: this.clock.newId(), tenantId: store.tenantId, name: input.customer.name, email, phone, kind: 'retail' }, now);
      // Known buyers keep their existing record: public input never rewrites it
      const customer = (await this.customers.findByContact({ email: draft.email, phone: draft.phone })) ?? draft;
      if (customer === draft) await this.customers.insert(draft);

      const order = Order.create(
        {
          id: this.clock.newId(),
          tenantId: store.tenantId,
          storeId: store.storeId,
          customerId: customer.id,
          notes: input.notes,
          shippingAddress: input.shippingAddress,
          isTest,
          items: cart.lines.map((line) => ({
            productId: line.productId,
            description: line.name,
            quantity: line.quantity,
            unitPriceCents: line.unitPriceCents,
          })),
        },
        this.clock.newId,
        now,
      );
      await this.orders.insert(order, input.origin ?? { source: 'storefront' });

      const { token, tokenHash } = newOrderAccessToken();
      await this.access.setTokenHash(order.id, tokenHash);
      if (key) {
        await this.access.insertCheckout({
          tenantId: store.tenantId,
          storeId: store.storeId,
          key,
          orderId: order.id,
          tokenCiphertext: await this.vault.encrypt(token, { tenantId: store.tenantId, purpose: checkoutTokenPurpose(store.storeId) }),
          now,
        });
      }
      return { snapshot: order.toSnapshot(), token, created: true, gateway };
    });

    // A separate transaction: a payment provider outage must not lose the order
    const onlinePayments = placed.gateway !== null;
    let checkoutUrl: string | null = null;
    let paymentIssue: CheckoutResult['paymentIssue'] = null;
    if (placed.snapshot.status === 'pending_payment') {
      if (!onlinePayments) {
        // No gateway: the store reviews the order and arranges the payment with the buyer
        paymentIssue = 'not_available';
      } else {
        try {
          checkoutUrl = (await this.paymentLinks.execute(store.tenantId, placed.snapshot.id)).checkoutUrl;
        } catch (error) {
          if (error instanceof BusinessRuleError) paymentIssue = 'not_available';
          else if (error instanceof GatewayError) paymentIssue = 'gateway_error';
          else throw error;
        }
      }
    }

    const items = placed.snapshot.items.map((item) => ({ description: item.description, quantity: item.quantity, unitPriceCents: item.unitPriceCents }));
    // Retried requests (same Idempotency-Key) must not e-mail the buyer and the team again
    if (placed.created) {
      void this.notifier?.orderPlaced({
        tenantId: store.tenantId,
        storeName: store.name,
        storeContactEmail: store.contactEmail,
        storeUrl: store.externalFrontendUrl,
        storeId: store.storeId,
        notifyWhatsapp: store.notifyWhatsappOnOrder,
        reference: placed.snapshot.id.slice(0, 8).toUpperCase(),
        customer: {
          name: typeof input.customer.name === 'string' ? input.customer.name.trim() : 'Cliente',
          email: typeof input.customer.email === 'string' && input.customer.email.trim() ? input.customer.email.trim().toLowerCase() : null,
          phone: typeof input.customer.phone === 'string' && input.customer.phone.trim() ? input.customer.phone.trim() : null,
        },
        items,
        totalCents: placed.snapshot.totalCents,
        checkoutUrl,
        onlinePayments,
        test: placed.snapshot.isTest,
      });
    }

    return {
      reference: placed.snapshot.id.slice(0, 8).toUpperCase(),
      token: placed.token,
      status: placed.snapshot.status,
      isTest: placed.snapshot.isTest,
      totalCents: placed.snapshot.totalCents,
      items,
      checkoutUrl,
      paymentIssue,
      onlinePayments,
    };
  }
}

// ---------------------------------------------------------------- following an order

export class OrderAccess {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly access: OrderAccessRepository,
  ) {}

  /** Resolves an order token to its tenant and order id. Any invalid token is "not found". */
  async resolve(token: unknown): Promise<{ orderId: string; tenantId: string }> {
    if (!isWellFormedOrderToken(token)) throw new NotFoundError('Order');
    const found = await this.runner.runAsSystem(() => this.access.findByTokenHash(hashOrderAccessToken(token)));
    if (!found) throw new NotFoundError('Order');
    return found;
  }
}

export class GetPublicOrder {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly orderAccess: OrderAccess,
    private readonly orders: OrderRepository,
    private readonly stores: StoreRepository,
    private readonly payments: PaymentRepository,
    private readonly events: ShipmentEventRepository | null = null,
    private readonly refunds: Pick<RefundRepository, 'listForOrder'> | null = null,
  ) {}

  async execute(token: unknown): Promise<PublicOrderView> {
    const { orderId, tenantId } = await this.orderAccess.resolve(token);
    return this.runner.run(tenantId, async () => {
      const order = await this.orders.findById(orderId);
      if (!order) throw new NotFoundError('Order');
      const snapshot = order.toSnapshot();
      const store = await this.stores.findById(snapshot.storeId);
      const payment = await this.payments.findLatestForOrder(orderId);
      const paymentsMode = (await this.stores.paymentsModes([snapshot.storeId])).get(snapshot.storeId) ?? 'none';
      const events = (await this.events?.listForOrder(orderId)) ?? [];
      const pendingRefundCents = ((await this.refunds?.listForOrder(orderId)) ?? [])
        .filter((refund) => refund.status === 'pending')
        .reduce((sum, refund) => sum + refund.amountCents, 0);
      return toPublicOrder(
        snapshot,
        { name: store?.name ?? '', slug: store?.slug ?? '', onlinePayments: paymentsMode !== 'none' },
        payment
          ? {
              status: payment.status,
              // A link is only useful while the order still waits for payment
              checkoutUrl: payment.status === 'pending' && snapshot.status === 'pending_payment' ? payment.checkoutUrl : null,
            }
          : null,
        events,
        pendingRefundCents,
      );
    });
  }
}

export class CreatePublicPaymentLink {
  constructor(
    private readonly orderAccess: OrderAccess,
    private readonly paymentLinks: Pick<CreatePaymentLink, 'execute'>,
  ) {}

  async execute(token: unknown, options: { acceptedMethods?: unknown; maxInstallments?: unknown } = {}): Promise<{ checkoutUrl: string | null }> {
    const { orderId, tenantId } = await this.orderAccess.resolve(token);
    const payment = await this.paymentLinks.execute(tenantId, orderId, options);
    return { checkoutUrl: payment.checkoutUrl };
  }
}

/** Lets staff (re)issue the link a customer uses to follow an order, e.g. to send it on WhatsApp. */
export class CreateOrderShareLink {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly orders: OrderRepository,
    private readonly access: OrderAccessRepository,
    private readonly audit: AuditLogger = NO_AUDIT,
  ) {}

  async execute(tenantId: string, orderId: string): Promise<{ token: string }> {
    assertUuid(orderId, 'orderId');
    return this.runner.run(tenantId, async () => {
      if (!(await this.orders.findById(orderId))) throw new NotFoundError('Order', orderId);
      const { token, tokenHash } = newOrderAccessToken();
      // Rotating invalidates any link issued before
      await this.access.setTokenHash(orderId, tokenHash);
      // Never the token itself
      await this.audit.record({
        tenantId,
        action: AUDIT_ACTIONS.orderShareLinkCreated,
        entityType: 'order',
        entityId: orderId,
        summary: `Customer access link of order ${orderId.slice(0, 8).toUpperCase()} issued`,
      });
      return { token };
    });
  }
}
