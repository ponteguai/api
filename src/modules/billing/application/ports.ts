import type { FeeWindow } from '../domain/fees';
import type { PlanGrant } from '../domain/plan-grant';
import type { Plan, PlanPrice } from '../domain/plans';
import type { Subscription, SubscriptionStatus } from '../domain/subscription';

/** The parts of a Stripe subscription the platform cares about. */
export interface StripeSubscriptionView {
  id: string;
  customerId: string;
  status: SubscriptionStatus;
  priceId: string | null;
  currency: string | null;
  startedAt: Date;
  currentPeriodStart: Date | null;
  currentPeriodEnd: Date | null;
  cancelAtPeriodEnd: boolean;
  endedAt: Date | null;
}

/** Stripe refused to change an invoice that is already finalized (or paid). */
export class InvoiceNotEditableError extends Error {
  constructor() {
    super('The invoice can no longer be changed');
    this.name = 'InvoiceNotEditableError';
  }
}

export interface BillingGateway {
  createCustomer(input: { tenantId: string; name: string; email: string | null }): Promise<{ id: string }>;
  createCheckoutSession(input: {
    customerId: string;
    priceId: string;
    tenantId: string;
    successUrl: string;
    cancelUrl: string;
    trialDays: number | null;
  }): Promise<{ url: string }>;
  createPortalSession(input: { customerId: string; returnUrl: string }): Promise<{ url: string }>;
  /** Stripe is the source of truth: webhooks only say "something changed", the state is read from here. */
  getSubscription(id: string): Promise<StripeSubscriptionView>;
  /** Ends the subscription now, without proration credit and without an extra invoice (platform deletion of the tenant). */
  cancelSubscription(id: string): Promise<void>;
  /** Adds a line to a draft invoice. Throws InvoiceNotEditableError when it is already finalized. */
  addInvoiceItem(input: {
    tenantId: string;
    customerId: string;
    invoiceId: string;
    amountCents: number;
    currency: string;
    description: string;
    idempotencyKey: string;
  }): Promise<{ id: string }>;
  /** Creates and finalizes a stand-alone invoice (used for the last period after a subscription ended). */
  createSettlementInvoice(input: {
    tenantId: string;
    customerId: string;
    amountCents: number;
    currency: string;
    description: string;
    /** Ledger key of the fee; also the base of the idempotency keys and echoed in the invoice metadata. */
    ledgerKey: string;
  }): Promise<{ invoiceId: string }>;
  /** Plan management (platform admin). Idempotency keys make retries safe: the same key returns the same object. */
  createProduct(input: { name: string; planKey: string; idempotencyKey: string }): Promise<{ id: string }>;
  createPrice(input: { productId: string; amountCents: number; planKey: string; idempotencyKey: string }): Promise<{ id: string }>;
  /** null when Stripe has no such price. */
  getPrice(id: string): Promise<StripePriceView | null>;
  /** Stops a price from being used for new subscriptions (existing subscribers keep it). Best effort for callers. */
  deactivatePrice(id: string): Promise<void>;
  /**
   * Adds the price to the Billing Portal configuration's allowed subscription-update products so tenants can switch to it.
   * `manual` when this could not be done automatically (no configuration, several of them, an API error).
   */
  allowPriceInPortal(input: { productId: string; priceId: string }): Promise<'done' | 'manual'>;
}

export interface StripePriceView {
  id: string;
  productId: string | null;
  active: boolean;
  currency: string;
  amountCents: number | null;
  /** `month` with interval_count 1 is the only recurrence the platform sells. */
  interval: string | null;
  intervalCount: number | null;
}

export interface BillingEvent {
  id: string;
  type: string;
  object: Record<string, unknown>;
}

export interface BillingWebhookVerifier {
  /** Throws UnauthenticatedError when the signature is missing or wrong. */
  verify(rawBody: Buffer, signature: string | undefined): BillingEvent;
}

export interface FeePeriod {
  id: string;
  tenantId: string;
  stripeInvoiceId: string;
  kind: 'renewal' | 'final';
  periodStart: Date;
  periodEnd: Date;
  revenueCents: number;
  feeBps: number;
  feeCents: number;
  currency: string | null;
  status: 'invoiced' | 'paid' | 'waived';
  stripeInvoiceItemId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface SubscriptionRepository {
  /** The current tenant's record. */
  find(): Promise<Subscription | null>;
  /** Same, locking the row so webhooks of one tenant are processed one at a time. */
  findForUpdate(): Promise<Subscription | null>;
  /** No-op when the tenant already has a record (two concurrent first checkouts share one Stripe customer). */
  insertIfAbsent(subscription: Subscription): Promise<void>;
  update(subscription: Subscription): Promise<void>;
  /** System scope: Stripe webhooks identify the customer, not the tenant. */
  findByCustomerId(customerId: string): Promise<Subscription | null>;
}

export interface FeePeriodRepository {
  exists(stripeInvoiceId: string): Promise<boolean>;
  insert(period: FeePeriod): Promise<void>;
  /** End of the most recent settled window, or null. */
  lastPeriodEnd(): Promise<Date | null>;
  markPaid(stripeInvoiceId: string, now: Date): Promise<boolean>;
  list(limit: number): Promise<FeePeriod[]>;
}

export interface RevenueRepository {
  /** Sum of what buyers kept on orders paid in [start, end): total minus refunds, excluding cancelled and fully refunded orders. */
  paidRevenue(window: FeeWindow): Promise<number>;
}

export interface UsageRepository {
  /** Serializes concurrent additions of the same tenant until the transaction ends. */
  lockTenant(): Promise<void>;
  countStores(): Promise<number>;
  countMembers(): Promise<number>;
  /** Messages the AI agents sent since `since`. */
  countAgentReplies(since: Date): Promise<number>;
  countChannels(): Promise<number>;
  countAgents(): Promise<number>;
  /** AI design runs since `since`. */
  countDesignRuns(since: Date): Promise<number>;
  recordDesignRun(tenantId: string, storeId: string, now: Date): Promise<void>;
  countPendingInvitations(now: Date): Promise<number>;
}

export const BILLING_GATEWAY = Symbol('BillingGateway');
export const BILLING_WEBHOOK_VERIFIER = Symbol('BillingWebhookVerifier');
export const SUBSCRIPTION_REPOSITORY = Symbol('SubscriptionRepository');
export const FEE_PERIOD_REPOSITORY = Symbol('FeePeriodRepository');
export const REVENUE_REPOSITORY = Symbol('RevenueRepository');
export const USAGE_REPOSITORY = Symbol('UsageRepository');

/** Plans live in the database (managed through /v1/admin/billing/plans) and are read through this cached catalog. */
export interface PlanCatalog {
  /** Every plan, archived ones included, ordered by sortOrder then key. */
  list(): Promise<Plan[]>;
  /** Plans a new subscriber may choose are a subset of these; the default plan is always included. */
  listActive(): Promise<Plan[]>;
  getByKey(key: string): Promise<Plan | null>;
  getDefault(): Promise<Plan>;
  /** Any price of any plan, current or retired. */
  resolveByStripePriceId(priceId: string): Promise<Plan | null>;
  currentPriceOf(plan: Plan): PlanPrice | null;
  /** Drops the cache: called after a write commits. Other instances catch up within the cache TTL. */
  invalidate(): void;
}

export interface SubscriberCount {
  planKey: string;
  /** null for rows that predate subscriptions.stripe_price_id (counted on the plan's current price). */
  stripePriceId: string | null;
  count: number;
}

export interface PlanRepository {
  listAll(): Promise<Plan[]>;
  findById(id: string): Promise<Plan | null>;
  findByKey(key: string): Promise<Plan | null>;
  /** Inserts the plan and its prices. */
  insert(plan: Plan): Promise<void>;
  update(id: string, patch: Partial<Pick<Plan, 'name' | 'description' | 'feeBps' | 'limits' | 'trialDays' | 'sortOrder' | 'status' | 'stripeProductId'>>, now: Date): Promise<void>;
  /** Retires the current price (if any) and makes this one current. */
  addPrice(planId: string, price: PlanPrice, now: Date): Promise<void>;
  /** Entitled subscriptions (trialing, active, past_due) per plan and price. System scope. */
  subscriberCounts(): Promise<SubscriberCount[]>;
}

export const PLAN_CATALOG = Symbol('PlanCatalog');
export const PLAN_REPOSITORY = Symbol('PlanRepository');

/**
 * Plans granted by the platform admin. Every method filters by `tenantId` explicitly: in a tenant scope RLS already limits
 * the rows to that tenant (read only), in the system scope (admin) this is what selects the tenant. Writes need the system scope.
 */
export interface PlanGrantRepository {
  /** The grant that is not revoked (at most one per tenant), whether or not it has expired. */
  findOpen(tenantId: string): Promise<PlanGrant | null>;
  /** Newest first. */
  list(tenantId: string, limit: number): Promise<PlanGrant[]>;
  /** Throws ConflictError when the tenant already has an open grant (a concurrent grant won). */
  insert(grant: PlanGrant): Promise<void>;
  /** Sets revoked_at/by when still open; false when it was already closed. */
  close(id: string, at: Date, by: string): Promise<boolean>;
}

export const PLAN_GRANT_REPOSITORY = Symbol('PlanGrantRepository');
