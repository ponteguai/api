import { randomUUID } from 'node:crypto';
import type { TenantTransactionRunner } from '../../../shared/application/tenant-transaction-runner.port';
import { BusinessRuleError, ValidationError } from '../../../shared/domain/errors';
import { feeCents, feeDescription, feeWindow, type FeeWindow } from '../domain/fees';
import { currentPrice, isPurchasable, legacyPrice, priceOf, UNLIMITED_PLAN, usageMonthEnd, usageMonthStart, type Plan } from '../domain/plans';
import { effectivePlan, isEntitled, type Subscription } from '../domain/subscription';
import { resolvePlan, type PlanSource, type ResolvedPlan } from '../domain/plan-grant';
import {
  InvoiceNotEditableError,
  type BillingGateway,
  type BillingWebhookVerifier,
  type FeePeriod,
  type FeePeriodRepository,
  type PlanCatalog,
  type PlanGrantRepository,
  type RevenueRepository,
  type StripeSubscriptionView,
  type SubscriptionRepository,
  type UsageRepository,
} from './ports';
import type { WebhookEventRepository } from '../../payments/application/ports';
import { NO_AUDIT, type AuditLogger } from '../../audit/application/audit';
import { AUDIT_ACTIONS, fieldChanges } from '../../audit/domain/audit';

interface Clock {
  newId: () => string;
  now: () => Date;
}

const defaultClock: Clock = { newId: randomUUID, now: () => new Date() };

export type Log = (message: string) => void;

/** The only currency the revenue (and so the fee) is measured in. */
const FEE_CURRENCY = 'brl';

const idOf = (value: unknown): string | null => {
  if (typeof value === 'string' && value) return value;
  if (value && typeof value === 'object' && typeof (value as { id?: unknown }).id === 'string') return (value as { id: string }).id;
  return null;
};

const dateOf = (seconds: unknown): Date | null => (typeof seconds === 'number' && Number.isFinite(seconds) ? new Date(seconds * 1000) : null);
const earliest = (a: Date, b: Date) => (a.getTime() <= b.getTime() ? a : b);

export interface PlanView {
  key: string;
  name: string;
  description: string | null;
  /** The price a NEW subscriber pays; for the tenant's own current plan, the price it actually subscribed to (grandfathered). */
  monthlyPriceCents: number;
  feeBps: number;
  limits: Plan['limits'];
  trialDays: number;
  purchasable: boolean;
}

const toPlanView = (plan: Plan, subscribedPriceId: string | null | undefined = undefined): PlanView => ({
  key: plan.key,
  name: plan.name,
  description: plan.description,
  // undefined: not this tenant's plan (what a new subscriber pays); null: this tenant's subscription predates price tracking
  monthlyPriceCents:
    (subscribedPriceId === undefined ? currentPrice(plan) : ((subscribedPriceId ? priceOf(plan, subscribedPriceId) : undefined) ?? legacyPrice(plan)))?.amountCents ?? 0,
  feeBps: plan.feeBps,
  limits: plan.limits,
  trialDays: plan.trialDays,
  purchasable: isPurchasable(plan),
});

export interface BillingOverview {
  enabled: boolean;
  plans: PlanView[];
  /** The plan the tenant gets right now: an active plan grant first, then the subscription, then the default plan. */
  currentPlan: PlanView;
  /** Where `currentPlan` comes from. */
  planSource: PlanSource;
  /** The active plan grant (given by the platform, no payment), when it decides `currentPlan`. */
  grant: { planKey: string; startsAt: Date; expiresAt: Date | null } | null;
  subscription: {
    status: Subscription['status'];
    planKey: string | null;
    startedAt: Date | null;
    currentPeriodEnd: Date | null;
    cancelAtPeriodEnd: boolean;
  } | null;
  usage: { stores: number; members: number; channels: number; agents: number; aiReplies: number };
  /** The calendar month (Brazil, UTC-3) the monthly limits count in. */
  monthlyPeriod: { start: Date; end: Date };
  /** Revenue counted so far towards the fee that will be added to the next renewal invoice. */
  upcomingFee: { periodStart: Date; revenueCents: number; feeBps: number; estimatedFeeCents: number; renewsAt: Date | null } | null;
}

export class GetBillingOverview {
  constructor(
    private readonly enabled: boolean,
    private readonly runner: TenantTransactionRunner,
    private readonly subscriptions: SubscriptionRepository,
    private readonly fees: FeePeriodRepository,
    private readonly revenue: RevenueRepository,
    private readonly usage: UsageRepository,
    private readonly catalog: PlanCatalog,
    private readonly grants: PlanGrantRepository,
    private readonly clock: Clock = defaultClock,
  ) {}

  execute(tenantId: string): Promise<BillingOverview> {
    return this.runner.run(tenantId, async () => {
      const now = this.clock.now();
      const subscription = await this.subscriptions.find();
      // Without billing there is a single plan with no limits and no fee
      const catalogPlans = this.enabled ? await this.catalog.list() : [UNLIMITED_PLAN];
      const resolved: ResolvedPlan = this.enabled
        ? resolvePlan(subscription, await this.grants.findOpen(tenantId), catalogPlans, now)
        : { plan: UNLIMITED_PLAN, source: 'default', grant: null };
      const plan = resolved.plan;
      // The Stripe subscription keeps its own plan (price, fee) while a grant decides the limits
      const subscriptionPlan = this.enabled ? effectivePlan(subscription, catalogPlans) : UNLIMITED_PLAN;
      const offered = catalogPlans.filter((candidate) => candidate.status === 'active' || candidate.key === plan.key || candidate.key === subscriptionPlan.key);
      // undefined = the tenant has no paid subscription (every plan shows its current price)
      const subscribedPriceId = this.enabled && subscription && isEntitled(subscription) ? subscription.stripePriceId : undefined;
      const priceIdOf = (candidate: Plan) => (candidate.key === subscriptionPlan.key ? subscribedPriceId : undefined);
      const monthStart = usageMonthStart(now);
      const [stores, members, pending, channels, agents, aiReplies] = await Promise.all([
        this.usage.countStores(),
        this.usage.countMembers(),
        this.usage.countPendingInvitations(now),
        this.usage.countChannels(),
        this.usage.countAgents(),
        this.usage.countAgentReplies(monthStart),
      ]);

      let upcomingFee: BillingOverview['upcomingFee'] = null;
      if (this.enabled && subscription && isEntitled(subscription) && subscription.startedAt) {
        const window = feeWindow(await this.fees.lastPeriodEnd(), subscription.startedAt, now);
        if (window) {
          const revenueCents = await this.revenue.paidRevenue(window);
          upcomingFee = {
            periodStart: window.start,
            revenueCents,
            feeBps: subscriptionPlan.feeBps,
            estimatedFeeCents: feeCents(revenueCents, subscriptionPlan.feeBps),
            renewsAt: subscription.currentPeriodEnd,
          };
        }
      }

      return {
        enabled: this.enabled,
        plans: offered.map((candidate) => toPlanView(candidate, priceIdOf(candidate))),
        currentPlan: toPlanView(plan, priceIdOf(plan)),
        planSource: resolved.source,
        grant: resolved.grant ? { planKey: resolved.grant.planKey, startsAt: resolved.grant.startsAt, expiresAt: resolved.grant.expiresAt } : null,
        subscription: subscription
          ? {
              status: subscription.status,
              planKey: subscription.planKey,
              startedAt: subscription.startedAt,
              currentPeriodEnd: subscription.currentPeriodEnd,
              cancelAtPeriodEnd: subscription.cancelAtPeriodEnd,
            }
          : null,
        usage: { stores, members: members + pending, channels, agents, aiReplies },
        monthlyPeriod: { start: monthStart, end: usageMonthEnd(now) },
        upcomingFee,
      };
    });
  }
}

export interface RedirectUrls {
  success: string;
  cancel: string;
  return: string;
}

export interface TenantNames {
  findName(tenantId: string): Promise<string | null>;
}

const requireGateway = (gateway: BillingGateway | null): BillingGateway => {
  if (!gateway) throw new BusinessRuleError('billing is not enabled on this platform');
  return gateway;
};

export class StartCheckout {
  constructor(
    private readonly gateway: BillingGateway | null,
    private readonly runner: TenantTransactionRunner,
    private readonly subscriptions: SubscriptionRepository,
    private readonly tenants: TenantNames,
    private readonly catalog: PlanCatalog,
    private readonly urls: RedirectUrls | null,
    private readonly clock: Clock = defaultClock,
    private readonly audit: AuditLogger = NO_AUDIT,
  ) {}

  async execute(tenantId: string, input: { planKey: unknown; billingEmail: string | null }): Promise<{ url: string }> {
    const gateway = requireGateway(this.gateway);
    if (typeof input.planKey !== 'string') throw new ValidationError('planKey is required');
    if (!this.urls) throw new BusinessRuleError('APP_URL is not configured');
    const urls = this.urls;

    return this.runner.run(tenantId, async () => {
      const plan = await this.catalog.getByKey(input.planKey as string);
      if (!plan) throw new ValidationError('unknown plan');
      const price = currentPrice(plan);
      if (plan.isDefault) throw new ValidationError('the default plan is not sold: it applies when there is no subscription');
      if (plan.status !== 'active' || !price) throw new ValidationError('this plan is not available for new subscriptions');

      let subscription = await this.subscriptions.find();
      if (subscription && isEntitled(subscription)) {
        throw new BusinessRuleError('this account already has an active subscription: change the plan in the billing portal');
      }

      if (!subscription) {
        const name = (await this.tenants.findName(tenantId)) ?? 'Customer';
        const customer = await gateway.createCustomer({ tenantId, name, email: input.billingEmail });
        const now = this.clock.now();
        await this.subscriptions.insertIfAbsent({
          id: this.clock.newId(),
          tenantId,
          stripeCustomerId: customer.id,
          stripeSubscriptionId: null,
          planKey: null,
          stripePriceId: null,
          status: 'none',
          currency: null,
          startedAt: null,
          currentPeriodStart: null,
          currentPeriodEnd: null,
          cancelAtPeriodEnd: false,
          finalSettledAt: null,
          createdAt: now,
          updatedAt: now,
        });
        subscription = await this.subscriptions.find();
      }
      if (!subscription) throw new BusinessRuleError('could not prepare the billing account');

      // A returning customer (earlier subscription ended) does not get another trial; the plan sets its own trial length
      const trialDays = subscription.stripeSubscriptionId ? null : plan.trialDays || null;
      const session = await gateway.createCheckoutSession({
        customerId: subscription.stripeCustomerId,
        priceId: price.stripePriceId,
        tenantId,
        successUrl: urls.success,
        cancelUrl: urls.cancel,
        trialDays,
      });
      await this.audit.record({
        tenantId,
        action: AUDIT_ACTIONS.billingCheckoutStarted,
        entityType: 'billing_session',
        summary: `Checkout started for plan ${plan.key}`,
        changes: { planKey: plan.key },
      });
      return session;
    });
  }
}

export class OpenBillingPortal {
  constructor(
    private readonly gateway: BillingGateway | null,
    private readonly runner: TenantTransactionRunner,
    private readonly subscriptions: SubscriptionRepository,
    private readonly urls: RedirectUrls | null,
    private readonly audit: AuditLogger = NO_AUDIT,
  ) {}

  async execute(tenantId: string): Promise<{ url: string }> {
    const gateway = requireGateway(this.gateway);
    if (!this.urls) throw new BusinessRuleError('APP_URL is not configured');
    const returnUrl = this.urls.return;
    return this.runner.run(tenantId, async () => {
      const subscription = await this.subscriptions.find();
      if (!subscription) throw new BusinessRuleError('there is no billing account yet: subscribe to a plan first');
      const session = await gateway.createPortalSession({ customerId: subscription.stripeCustomerId, returnUrl });
      await this.audit.record({ tenantId, action: AUDIT_ACTIONS.billingPortalOpened, entityType: 'billing_session', summary: 'Billing portal opened' });
      return session;
    });
  }
}

export class ListFeePeriods {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly fees: FeePeriodRepository,
  ) {}

  execute(tenantId: string, limit = 50): Promise<FeePeriod[]> {
    return this.runner.run(tenantId, () => this.fees.list(Math.min(Math.max(1, limit), 200)));
  }
}

export interface StripeWebhookOutcome {
  handled: boolean;
  reason?: string;
}

const HANDLED_EVENTS = new Set([
  'checkout.session.completed',
  'customer.subscription.created',
  'customer.subscription.updated',
  'customer.subscription.deleted',
  'invoice.created',
  'invoice.paid',
  'invoice.payment_failed',
]);

/**
 * Keeps the subscription in sync with Stripe and settles the revenue fee.
 *
 * Payloads only say that something changed: the subscription is always read back from Stripe, so events that arrive
 * late or out of order cannot move the state backwards. Everything for a tenant runs in one transaction under the
 * subscription row lock; a failure rolls the event record back, so Stripe retries it.
 */
export class HandleStripeWebhook {
  constructor(
    private readonly verifier: BillingWebhookVerifier,
    private readonly gateway: BillingGateway,
    private readonly runner: TenantTransactionRunner,
    private readonly subscriptions: SubscriptionRepository,
    private readonly fees: FeePeriodRepository,
    private readonly revenue: RevenueRepository,
    private readonly events: WebhookEventRepository,
    private readonly catalog: PlanCatalog,
    private readonly log: Log = () => undefined,
    private readonly clock: Clock = defaultClock,
    private readonly audit: AuditLogger = NO_AUDIT,
  ) {}

  async execute(rawBody: Buffer, signature: string | undefined): Promise<StripeWebhookOutcome> {
    const event = this.verifier.verify(rawBody, signature);
    if (!HANDLED_EVENTS.has(event.type)) return { handled: false, reason: 'ignored_event' };

    const customerId = idOf(event.object.customer);
    if (!customerId) return { handled: false, reason: 'no_customer' };
    // Stripe identifies the customer, not the tenant: discover it (the customer may also be unrelated to the platform)
    const known = await this.runner.runAsSystem(() => this.subscriptions.findByCustomerId(customerId));
    if (!known) return { handled: false, reason: 'unknown_customer' };

    return this.runner.run(known.tenantId, async () => {
      const now = this.clock.now();
      if (!(await this.events.recordIfNew('stripe', event.id, event.type, known.tenantId, now))) {
        return { handled: false, reason: 'duplicate' };
      }
      const subscription = await this.subscriptions.findForUpdate();
      if (!subscription || subscription.stripeCustomerId !== customerId) return { handled: false, reason: 'unknown_customer' };

      const object = event.object;
      switch (event.type) {
        case 'checkout.session.completed': {
          const subscriptionId = idOf(object.subscription);
          if (!subscriptionId) return { handled: false, reason: 'not_a_subscription_checkout' };
          return this.toOutcome(await this.sync(subscription, subscriptionId, now));
        }
        case 'customer.subscription.created':
        case 'customer.subscription.updated':
        case 'customer.subscription.deleted': {
          const subscriptionId = idOf(object.id);
          if (!subscriptionId) return { handled: false, reason: 'no_subscription' };
          return this.toOutcome(await this.sync(subscription, subscriptionId, now));
        }
        case 'invoice.created':
          return this.invoiceCreated(subscription, object, now);
        case 'invoice.paid': {
          // The stand-alone final invoice carries the ledger key; a renewal invoice is its own key
          const metadata = (object.metadata ?? {}) as Record<string, unknown>;
          const key = typeof metadata.ledger_key === 'string' ? metadata.ledger_key : idOf(object.id);
          if (!key) return { handled: false, reason: 'no_invoice' };
          return (await this.fees.markPaid(key, now)) ? { handled: true } : { handled: false, reason: 'no_fee_on_invoice' };
        }
        default: {
          // invoice.payment_failed: Stripe moves the subscription to past_due or unpaid
          const subscriptionId = invoiceSubscriptionId(object);
          if (!subscriptionId) return { handled: false, reason: 'no_subscription' };
          return this.toOutcome(await this.sync(subscription, subscriptionId, now));
        }
      }
    });
  }

  private toOutcome(result: SyncResult): StripeWebhookOutcome {
    return 'reason' in result ? { handled: false, reason: result.reason } : { handled: true };
  }

  /**
   * Platform deletion of a tenant: ends its Stripe subscription now (no proration credit) and settles the revenue fee earned since
   * the last renewal through the same final-settlement path a cancellation webhook takes (`final:<subscription>`, idempotent).
   * Safe to retry. The Stripe customer and its invoices stay in Stripe (fiscal records, collection of the final invoice).
   */
  async closeForDeletion(tenantId: string): Promise<'none' | 'canceled'> {
    return this.runner.run(tenantId, async () => {
      const subscription = await this.subscriptions.findForUpdate();
      if (!subscription?.stripeSubscriptionId) return 'none';
      const view = await this.gateway.getSubscription(subscription.stripeSubscriptionId);
      if (view.status !== 'canceled' && view.status !== 'incomplete_expired') await this.gateway.cancelSubscription(view.id);
      const synced = await this.sync(subscription, view.id, this.clock.now());
      if ('reason' in synced) throw new BusinessRuleError(`the Stripe subscription could not be settled (${synced.reason})`);
      return 'canceled';
    });
  }

  /** The plan a Stripe price belongs to, current or retired. A miss refreshes the cache once: the plan may have been created on another instance. */
  private async planOfPrice(priceId: string | null): Promise<Plan | null> {
    if (!priceId) return null;
    const cached = await this.catalog.resolveByStripePriceId(priceId);
    if (cached) return cached;
    this.catalog.invalidate();
    return this.catalog.resolveByStripePriceId(priceId);
  }

  /** The plan whose fee rate applies: read now (at invoice creation or settlement), so edits take effect from the next invoice. */
  private async feePlan(view: StripeSubscriptionView, stored: Subscription): Promise<Plan> {
    // Money: never charge from a cache that may be up to 30 s behind an edit made on another instance
    this.catalog.invalidate();
    return (
      (await this.planOfPrice(view.priceId)) ??
      (stored.planKey ? await this.catalog.getByKey(stored.planKey) : null) ??
      (await this.catalog.getDefault())
    );
  }

  private async sync(stored: Subscription, subscriptionId: string, now: Date): Promise<SyncResult> {
    let view = await this.gateway.getSubscription(subscriptionId);
    if (view.customerId !== stored.stripeCustomerId) return { reason: 'customer_mismatch' };

    const adopting = stored.stripeSubscriptionId !== view.id;
    // The trial belongs to the plan it was started on: switching plans (billing portal) ends it, so a trial of a cheap plan
    // cannot be used to run a bigger one for free. Stripe then charges the new price now and sends the updated subscription again.
    if (!adopting && view.status === 'trialing' && stored.stripePriceId && view.priceId && stored.stripePriceId !== view.priceId) {
      await this.gateway.endTrial(view.id);
      this.log(`Billing: the trial of ${view.id} ended early because the plan changed (${stored.stripePriceId} -> ${view.priceId})`);
      view = await this.gateway.getSubscription(subscriptionId);
    }
    const ended = view.status === 'canceled' || view.status === 'incomplete_expired';
    // A late event about an older, ended subscription must not overwrite the current one
    if (adopting && stored.stripeSubscriptionId && ended) return { reason: 'stale_subscription' };

    const plan = await this.planOfPrice(view.priceId);
    const startedAt = adopting ? view.startedAt : (stored.startedAt ?? view.startedAt);
    let finalSettledAt = adopting ? null : stored.finalSettledAt;

    if (view.status === 'canceled' && !finalSettledAt) {
      await this.settleFinal(stored, view, startedAt, await this.feePlan(view, stored), now);
      finalSettledAt = now;
    }

    const subscription: Subscription = {
      ...stored,
      stripeSubscriptionId: view.id,
      planKey: plan?.key ?? null,
      stripePriceId: plan ? view.priceId : null,
      status: view.status,
      currency: view.currency ?? stored.currency,
      startedAt,
      currentPeriodStart: view.currentPeriodStart,
      currentPeriodEnd: view.currentPeriodEnd,
      cancelAtPeriodEnd: view.cancelAtPeriodEnd,
      finalSettledAt,
      updatedAt: now,
    };
    await this.subscriptions.update(subscription);
    // Plan or status moved (Stripe is the source): who did it is Stripe, not a person
    if (stored.planKey !== subscription.planKey || stored.status !== subscription.status) {
      await this.audit.record({
        tenantId: stored.tenantId,
        action: AUDIT_ACTIONS.billingSubscriptionChanged,
        entityType: 'subscription',
        entityId: stored.id,
        summary: `Subscription ${stored.status} -> ${subscription.status}, plan ${stored.planKey ?? 'none'} -> ${subscription.planKey ?? 'none'}`,
        changes: fieldChanges(stored, subscription, ['planKey', 'status', 'cancelAtPeriodEnd']),
        actor: { type: 'webhook', id: 'stripe', label: null },
      });
    }
    return { subscription, view };
  }

  /** Adds the fee for the period that just ended to the renewal invoice, which is still a draft when this event arrives. */
  private async invoiceCreated(stored: Subscription, object: Record<string, unknown>, now: Date): Promise<StripeWebhookOutcome> {
    if (object.billing_reason !== 'subscription_cycle') return { handled: false, reason: 'not_a_renewal' };
    const invoiceId = idOf(object.id);
    const subscriptionId = invoiceSubscriptionId(object);
    if (!invoiceId || !subscriptionId) return { handled: false, reason: 'no_subscription' };
    if (await this.fees.exists(invoiceId)) return { handled: false, reason: 'already_settled' };

    // The plan (and its fee rate) in force right now, straight from Stripe
    const synced = await this.sync(stored, subscriptionId, now);
    if ('reason' in synced) return { handled: false, reason: synced.reason };
    const { subscription, view } = synced;
    if (!subscription.startedAt) return { handled: false, reason: 'nothing_to_settle' };

    // `period_end` of a renewal invoice is the end of the period just closed, i.e. the renewal instant
    const periodEnd = earliest(dateOf(object.period_end) ?? dateOf(object.created) ?? now, now);
    const window = feeWindow(await this.fees.lastPeriodEnd(), subscription.startedAt, periodEnd);
    if (!window) return { handled: false, reason: 'nothing_to_settle' };

    const plan = await this.feePlan(view, subscription);
    const revenueCents = await this.revenue.paidRevenue(window);
    const fee = feeCents(revenueCents, plan.feeBps);
    const currency = (typeof object.currency === 'string' ? object.currency : (subscription.currency ?? '')).toLowerCase();

    let itemId: string | null = null;
    if (fee > 0) {
      if (currency !== FEE_CURRENCY) {
        this.log(`Billing: the fee of tenant ${subscription.tenantId} was not charged: the subscription currency is ${currency || 'unknown'}, only ${FEE_CURRENCY} is supported`);
        return { handled: false, reason: 'unsupported_currency' };
      }
      try {
        const item = await this.gateway.addInvoiceItem({
          tenantId: subscription.tenantId,
          customerId: subscription.stripeCustomerId,
          invoiceId,
          amountCents: fee,
          currency,
          description: feeDescription(window, revenueCents, plan.feeBps),
          idempotencyKey: `fee:${invoiceId}`,
        });
        itemId = item.id;
      } catch (error) {
        if (!(error instanceof InvoiceNotEditableError)) throw error;
        // Nothing is recorded: this window is included in the next renewal (the next window starts where the last settled one ended)
        this.log(`Billing: invoice ${invoiceId} was already finalized; the fee of tenant ${subscription.tenantId} carries over to the next renewal`);
        return { handled: false, reason: 'invoice_not_editable' };
      }
    }

    await this.fees.insert(this.ledgerRow(subscription.tenantId, invoiceId, 'renewal', window, revenueCents, plan, fee, currency, itemId, now));
    return { handled: true };
  }

  /** After the subscription ended there is no renewal to carry the fee: bill what was earned since the last one. */
  private async settleFinal(stored: Subscription, view: StripeSubscriptionView, startedAt: Date, plan: Plan, now: Date): Promise<void> {
    const key = `final:${view.id}`;
    if (await this.fees.exists(key)) return;

    const window = feeWindow(await this.fees.lastPeriodEnd(), startedAt, earliest(view.endedAt ?? now, now));
    if (!window) return;
    const revenueCents = await this.revenue.paidRevenue(window);
    const fee = feeCents(revenueCents, plan.feeBps);
    const currency = (view.currency ?? stored.currency ?? '').toLowerCase();

    if (fee > 0 && currency !== FEE_CURRENCY) {
      this.log(`Billing: the final fee of tenant ${stored.tenantId} was not charged: the subscription currency is ${currency || 'unknown'}`);
      return;
    }
    if (fee > 0) {
      await this.gateway.createSettlementInvoice({
        tenantId: stored.tenantId,
        customerId: stored.stripeCustomerId,
        amountCents: fee,
        currency,
        description: feeDescription(window, revenueCents, plan.feeBps),
        ledgerKey: key,
      });
    }
    await this.fees.insert(this.ledgerRow(stored.tenantId, key, 'final', window, revenueCents, plan, fee, currency || null, null, now));
  }

  private ledgerRow(
    tenantId: string,
    stripeInvoiceId: string,
    kind: FeePeriod['kind'],
    window: FeeWindow,
    revenueCents: number,
    plan: Plan,
    fee: number,
    currency: string | null,
    itemId: string | null,
    now: Date,
  ): FeePeriod {
    return {
      id: this.clock.newId(),
      tenantId,
      stripeInvoiceId,
      kind,
      periodStart: window.start,
      periodEnd: window.end,
      revenueCents,
      feeBps: plan.feeBps,
      feeCents: fee,
      currency,
      status: fee > 0 ? 'invoiced' : 'waived',
      stripeInvoiceItemId: itemId,
      createdAt: now,
      updatedAt: now,
    };
  }
}

type SyncResult = { subscription: Subscription; view: StripeSubscriptionView } | { reason: string };

/** The subscription of an invoice: `parent.subscription_details` in current API versions, `subscription` in older ones. */
function invoiceSubscriptionId(invoice: Record<string, unknown>): string | null {
  const parent = invoice.parent as { subscription_details?: { subscription?: unknown } } | null | undefined;
  return idOf(parent?.subscription_details?.subscription) ?? idOf(invoice.subscription);
}
