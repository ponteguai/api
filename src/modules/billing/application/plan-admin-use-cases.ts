import { createHash, randomUUID } from 'node:crypto';
import type { TenantTransactionRunner } from '../../../shared/application/tenant-transaction-runner.port';
import { BillingNotConfiguredError, BusinessRuleError, ConflictError, NotFoundError, ValidationError } from '../../../shared/domain/errors';
import { assertUuid } from '../../../shared/domain/validation';
import { NO_AUDIT, type AuditLogger } from '../../audit/application/audit';
import { AUDIT_ACTIONS, AUDIT_FIELD_ALLOWLIST, createdFields, fieldChanges } from '../../audit/domain/audit';
import { currentPrice, legacyPrice, priceOf, type CreatePlanInput, type Plan, type PlanPrice, type UpdatePlanInput } from '../domain/plans';
import type { BillingGateway, PlanCatalog, PlanRepository, StripePriceView, SubscriberCount } from './ports';

export type Log = (message: string) => void;

interface Clock {
  newId: () => string;
  now: () => Date;
}

const defaultClock: Clock = { newId: randomUUID, now: () => new Date() };

export interface AdminPlanPriceView {
  id: string;
  stripePriceId: string;
  amountCents: number;
  status: PlanPrice['status'];
  createdAt: Date;
  /** Entitled subscriptions (trialing, active, past_due) on this price. */
  subscribers: number;
}

export interface AdminPlanView {
  id: string;
  key: string;
  name: string;
  description: string | null;
  feeBps: number;
  limits: Plan['limits'];
  trialDays: number;
  isDefault: boolean;
  status: Plan['status'];
  sortOrder: number;
  stripeProductId: string | null;
  /** Current price first, then the retired ones (still serving the subscribers grandfathered on them). */
  prices: AdminPlanPriceView[];
  /** Entitled subscriptions on the plan; null for the default plan (it is whatever is left: tenants without a paid subscription). */
  subscribers: number | null;
}

export function toAdminPlanView(plan: Plan, counts: readonly SubscriberCount[]): AdminPlanView {
  const mine = counts.filter((row) => row.planKey === plan.key);
  const legacy = legacyPrice(plan);
  const onPrice = (price: PlanPrice) =>
    mine.filter((row) => row.stripePriceId === price.stripePriceId || (row.stripePriceId === null && legacy?.stripePriceId === price.stripePriceId)).reduce((sum, row) => sum + row.count, 0);
  return {
    id: plan.id,
    key: plan.key,
    name: plan.name,
    description: plan.description,
    feeBps: plan.feeBps,
    limits: plan.limits,
    trialDays: plan.trialDays,
    isDefault: plan.isDefault,
    status: plan.status,
    sortOrder: plan.sortOrder,
    stripeProductId: plan.stripeProductId,
    prices: plan.prices.map((price) => ({ id: price.id, stripePriceId: price.stripePriceId, amountCents: price.amountCents, status: price.status, createdAt: price.createdAt, subscribers: onPrice(price) })),
    subscribers: plan.isDefault ? null : mine.reduce((sum, row) => sum + row.count, 0),
  };
}

/** The flat, scalar shape of a plan that goes through the audit allowlist. */
export function auditShape(plan: Plan): Record<string, unknown> {
  const current = currentPrice(plan);
  return {
    key: plan.key,
    name: plan.name,
    description: plan.description,
    feeBps: plan.feeBps,
    limitsStores: plan.limits.stores,
    limitsMembers: plan.limits.members,
    limitsChannels: plan.limits.channels,
    limitsAgents: plan.limits.agents,
    limitsAiRepliesPerMonth: plan.limits.aiRepliesPerMonth,
    limitsDesignRunsPerMonth: plan.limits.designRunsPerMonth,
    trialDays: plan.trialDays,
    sortOrder: plan.sortOrder,
    status: plan.status,
    monthlyPriceCents: current?.amountCents ?? null,
    stripePriceId: current?.stripePriceId ?? null,
  };
}

export const AUDIT_FIELDS = AUDIT_FIELD_ALLOWLIST.billing_plan!;
const EDITABLE_FIELDS = AUDIT_FIELDS.filter((field) => field !== 'key');
export { EDITABLE_FIELDS };

const requireGateway = (gateway: BillingGateway | null): BillingGateway => {
  if (!gateway) throw new BillingNotConfiguredError('Stripe is not configured (STRIPE_SECRET_KEY): paid plans and price changes need it');
  return gateway;
};

/**
 * A price can back a plan only when it is what the platform sells: active, monthly, BRL and with a known amount.
 * Returns the amount as Stripe reports it (the database never invents one).
 */
export function assertSellablePrice(priceId: string, price: StripePriceView | null): number {
  if (!price) throw new ValidationError(`Stripe has no price ${priceId}`);
  const problems = [
    price.active ? null : 'it is inactive',
    price.interval === 'month' && price.intervalCount === 1 ? null : 'it is not a monthly recurring price',
    price.currency.toLowerCase() === 'brl' ? null : `its currency is ${price.currency.toUpperCase()} (the platform sells in BRL)`,
    price.amountCents !== null && price.amountCents > 0 ? null : 'it has no fixed amount',
  ].filter(Boolean);
  if (problems.length > 0) throw new ValidationError(`Stripe price ${priceId} cannot be used: ${problems.join(', ')}`);
  return price.amountCents!;
}

/** A stable uuid from the caller's Idempotency-Key, so a retried create finds the plan it already made. */
const idFromKey = (planKey: string, idempotencyKey: string): string => {
  const hex = createHash('sha256').update(`plan:${planKey}:${idempotencyKey}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

export function parseIdempotencyKey(value: string | undefined): string | null {
  if (value === undefined) return null;
  if (!/^[A-Za-z0-9._:-]{8,128}$/.test(value)) throw new ValidationError('Idempotency-Key must have 8-128 characters (letters, digits, . _ : -)');
  return value;
}

export class ListAdminPlans {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly plans: PlanRepository,
  ) {}

  /** Straight from the database (not the cache): the admin screen must show what was just written. */
  execute(): Promise<{ items: AdminPlanView[]; total: number }> {
    return this.runner.runAsSystem(async () => {
      const [plans, counts] = [await this.plans.listAll(), await this.plans.subscriberCounts()];
      return { items: plans.map((plan) => toAdminPlanView(plan, counts)), total: plans.length };
    });
  }
}

export class GetAdminPlan {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly plans: PlanRepository,
  ) {}

  execute(planId: string): Promise<AdminPlanView> {
    assertUuid(planId, 'planId');
    return this.runner.runAsSystem(async () => {
      const plan = await this.plans.findById(planId);
      if (!plan) throw new NotFoundError('Plan', planId);
      return toAdminPlanView(plan, await this.plans.subscriberCounts());
    });
  }
}

export class CreateAdminPlan {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly plans: PlanRepository,
    private readonly catalog: PlanCatalog,
    private readonly gateway: BillingGateway | null,
    private readonly audit: AuditLogger = NO_AUDIT,
    private readonly log: Log = () => undefined,
    private readonly clock: Clock = defaultClock,
  ) {}

  /** `replayed` is true when the same Idempotency-Key had already created this plan: nothing new happened. */
  async execute(input: CreatePlanInput, idempotencyKey: string | null = null): Promise<{ plan: AdminPlanView; replayed: boolean }> {
    const planId = idempotencyKey ? idFromKey(input.key, idempotencyKey) : this.clock.newId();

    // Fail before touching Stripe when the plan can already be refused
    const existing = await this.runner.runAsSystem(async () => ({ plans: await this.plans.listAll(), counts: await this.plans.subscriberCounts() }));
    const sameKey = existing.plans.find((plan) => plan.key === input.key);
    if (sameKey) {
      if (sameKey.id === planId && idempotencyKey) return { plan: toAdminPlanView(sameKey, existing.counts), replayed: true };
      throw new ConflictError(`a plan with the key "${input.key}" already exists`);
    }

    const gateway = requireGateway(this.gateway);
    const now = this.clock.now();
    let productId: string;
    let price: { stripePriceId: string; amountCents: number };

    if (input.stripePriceId) {
      const owner = existing.plans.find((plan) => priceOf(plan, input.stripePriceId!));
      if (owner) throw new ConflictError(`that Stripe price already belongs to the plan "${owner.key}"`);
      const view = await gateway.getPrice(input.stripePriceId);
      price = { stripePriceId: input.stripePriceId, amountCents: assertSellablePrice(input.stripePriceId, view) };
      if (!view?.productId) throw new ValidationError(`Stripe price ${input.stripePriceId} has no product`);
      productId = view.productId;
    } else {
      const amountCents = input.monthlyPriceCents!;
      productId = (await gateway.createProduct({ name: input.name, planKey: input.key, idempotencyKey: `plan:${planId}:product` })).id;
      price = { stripePriceId: (await gateway.createPrice({ productId, amountCents, planKey: input.key, idempotencyKey: `plan:${planId}:price:${amountCents}:1` })).id, amountCents };
    }

    const plan: Plan = {
      id: planId,
      key: input.key,
      name: input.name,
      description: input.description ?? null,
      feeBps: input.feeBps,
      limits: input.limits,
      trialDays: input.trialDays ?? 0,
      isDefault: false,
      status: 'active',
      sortOrder: input.sortOrder ?? 0,
      stripeProductId: productId,
      prices: [{ id: this.clock.newId(), stripePriceId: price.stripePriceId, amountCents: price.amountCents, status: 'current', createdAt: now }],
    };

    try {
      await this.runner.runAsSystem(async () => {
        await this.plans.insert(plan);
        await this.audit.record({
          tenantId: null,
          action: AUDIT_ACTIONS.adminBillingPlanCreated,
          entityType: 'billing_plan',
          entityId: plan.id,
          summary: `Plan ${plan.key} created`,
          changes: createdFields(auditShape(plan), AUDIT_FIELDS),
        });
      });
    } catch (error) {
      // The Stripe objects stay (harmless: nothing sells them); the ids make them easy to adopt or archive by hand
      this.log(`Billing: plan ${plan.key} was NOT saved after Stripe succeeded (product ${productId}, price ${price.stripePriceId}): ${error instanceof Error ? error.message : 'unknown error'}`);
      throw error;
    }
    this.catalog.invalidate();
    return { plan: await this.reload(plan.id), replayed: false };
  }

  private reload(planId: string): Promise<AdminPlanView> {
    return this.runner.runAsSystem(async () => toAdminPlanView((await this.plans.findById(planId))!, await this.plans.subscriberCounts()));
  }
}

export class UpdateAdminPlan {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly plans: PlanRepository,
    private readonly catalog: PlanCatalog,
    private readonly audit: AuditLogger = NO_AUDIT,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** The key never changes (a body with `key` is rejected). Fee changes apply from each subscriber's next renewal invoice. */
  async execute(planId: string, input: UpdatePlanInput): Promise<AdminPlanView> {
    assertUuid(planId, 'planId');
    const view = await this.runner.runAsSystem(async () => {
      const before = await this.plans.findById(planId);
      if (!before) throw new NotFoundError('Plan', planId);
      if (before.isDefault && input.trialDays !== undefined && input.trialDays !== 0) throw new BusinessRuleError('the default plan has no trial: it applies when there is no subscription');

      const after: Plan = {
        ...before,
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.feeBps !== undefined ? { feeBps: input.feeBps } : {}),
        ...(input.limits !== undefined ? { limits: input.limits } : {}),
        ...(input.trialDays !== undefined ? { trialDays: input.trialDays } : {}),
        ...(input.sortOrder !== undefined ? { sortOrder: input.sortOrder } : {}),
      };
      const changes = fieldChanges(auditShape(before), auditShape(after), EDITABLE_FIELDS);
      if (Object.keys(changes).length > 0) {
        await this.plans.update(
          planId,
          { name: after.name, description: after.description, feeBps: after.feeBps, limits: after.limits, trialDays: after.trialDays, sortOrder: after.sortOrder },
          this.now(),
        );
        await this.audit.record({
          tenantId: null,
          action: AUDIT_ACTIONS.adminBillingPlanUpdated,
          entityType: 'billing_plan',
          entityId: planId,
          summary: `Plan ${before.key} updated`,
          changes,
        });
      }
      return toAdminPlanView((await this.plans.findById(planId))!, await this.plans.subscriberCounts());
    });
    this.catalog.invalidate();
    return view;
  }
}

export type PortalSync = 'done' | 'manual';

export interface PriceChangeResult {
  plan: AdminPlanView;
  /** Subscribers still paying a retired (grandfathered) price. */
  subscribersOnRetiredPrices: number;
  /** `done`: the new price was added to the Stripe Billing Portal's allowed updates; `manual`: do it in the Stripe dashboard. */
  portalSync: PortalSync;
}

export class ChangeAdminPlanPrice {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly plans: PlanRepository,
    private readonly catalog: PlanCatalog,
    private readonly gateway: BillingGateway | null,
    private readonly audit: AuditLogger = NO_AUDIT,
    private readonly log: Log = () => undefined,
    private readonly clock: Clock = defaultClock,
  ) {}

  /**
   * Stripe prices are immutable: this creates a new price on the plan's product and retires the old one. Subscribers stay
   * on the price they have (grandfathered) and still resolve to the plan; new checkouts use the new price.
   */
  async execute(planId: string, { monthlyPriceCents }: { monthlyPriceCents: number }): Promise<PriceChangeResult> {
    assertUuid(planId, 'planId');
    const gateway = requireGateway(this.gateway);

    const before = await this.runner.runAsSystem(() => this.plans.findById(planId));
    if (!before) throw new NotFoundError('Plan', planId);
    if (before.isDefault) throw new BusinessRuleError('the default plan has no price');
    if (before.status !== 'active') throw new BusinessRuleError('an archived plan has no price to change: unarchive it first');
    const old = currentPrice(before);
    if (old?.amountCents === monthlyPriceCents) throw new ConflictError('that is already the current price');

    // Stripe first (idempotent: a retry of the same change reuses the same objects); the database only changes when it worked
    const productId = before.stripeProductId ?? (old ? ((await gateway.getPrice(old.stripePriceId))?.productId ?? null) : null) ?? (await gateway.createProduct({ name: before.name, planKey: before.key, idempotencyKey: `plan:${before.id}:product` })).id;
    const created = await gateway.createPrice({ productId, amountCents: monthlyPriceCents, planKey: before.key, idempotencyKey: `plan:${before.id}:price:${monthlyPriceCents}:${before.prices.length + 1}` });
    const now = this.clock.now();

    let view: AdminPlanView;
    try {
      view = await this.runner.runAsSystem(async () => {
        const locked = await this.plans.findById(planId);
        if (!locked || locked.prices.length !== before.prices.length) throw new ConflictError('the plan changed while the price was being created: try again');
        if (!locked.stripeProductId) await this.plans.update(planId, { stripeProductId: productId }, now);
        await this.plans.addPrice(planId, { id: this.clock.newId(), stripePriceId: created.id, amountCents: monthlyPriceCents, status: 'current', createdAt: now }, now);
        await this.audit.record({
          tenantId: null,
          action: AUDIT_ACTIONS.adminBillingPlanPriceChanged,
          entityType: 'billing_plan',
          entityId: planId,
          summary: `Plan ${before.key} price ${old?.amountCents ?? 'none'} -> ${monthlyPriceCents}`,
          changes: {
            monthlyPriceCents: { before: old?.amountCents ?? null, after: monthlyPriceCents },
            stripePriceId: { before: old?.stripePriceId ?? null, after: created.id },
          },
        });
        return toAdminPlanView((await this.plans.findById(planId))!, await this.plans.subscriberCounts());
      });
    } catch (error) {
      this.log(`Billing: the new price of plan ${before.key} was NOT saved after Stripe succeeded (product ${productId}, price ${created.id}): ${error instanceof Error ? error.message : 'unknown error'}`);
      throw error;
    }
    this.catalog.invalidate();

    // Best effort from here: the price change itself is done and committed. The portal is updated first: it may still
    // list the old price, which Stripe would refuse once that price is inactive.
    const portalSync = await gateway.allowPriceInPortal({ productId, priceId: created.id }).catch((): PortalSync => 'manual');
    if (old) {
      try {
        await gateway.deactivatePrice(old.stripePriceId);
      } catch (error) {
        this.log(`Billing: could not archive the retired Stripe price ${old.stripePriceId} of plan ${before.key}: ${error instanceof Error ? error.message : 'unknown error'}`);
      }
    }
    return {
      plan: view,
      subscribersOnRetiredPrices: view.prices.filter((price) => price.status === 'retired').reduce((sum, price) => sum + price.subscribers, 0),
      portalSync,
    };
  }
}

abstract class SetPlanStatus {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly plans: PlanRepository,
    private readonly catalog: PlanCatalog,
    private readonly audit: AuditLogger,
    private readonly now: () => Date,
    private readonly target: Plan['status'],
  ) {}

  async execute(planId: string): Promise<AdminPlanView> {
    assertUuid(planId, 'planId');
    const view = await this.runner.runAsSystem(async () => {
      const plan = await this.plans.findById(planId);
      if (!plan) throw new NotFoundError('Plan', planId);
      if (this.target === 'archived' && plan.isDefault) throw new BusinessRuleError('the default plan cannot be archived: it serves every tenant without a subscription');
      if (plan.status === this.target) throw new ConflictError(`the plan is already ${this.target}`);
      await this.plans.update(planId, { status: this.target }, this.now());
      await this.audit.record({
        tenantId: null,
        action: this.target === 'archived' ? AUDIT_ACTIONS.adminBillingPlanArchived : AUDIT_ACTIONS.adminBillingPlanUnarchived,
        entityType: 'billing_plan',
        entityId: planId,
        summary: `Plan ${plan.key} ${this.target}`,
        changes: { status: { before: plan.status, after: this.target } },
      });
      return toAdminPlanView((await this.plans.findById(planId))!, await this.plans.subscriberCounts());
    });
    this.catalog.invalidate();
    return view;
  }
}

/** Archived plans cannot be chosen by new subscribers but keep serving the existing ones. Nothing is ever deleted. */
export class ArchiveAdminPlan extends SetPlanStatus {
  constructor(runner: TenantTransactionRunner, plans: PlanRepository, catalog: PlanCatalog, audit: AuditLogger = NO_AUDIT, now: () => Date = () => new Date()) {
    super(runner, plans, catalog, audit, now, 'archived');
  }
}

export class UnarchiveAdminPlan extends SetPlanStatus {
  constructor(runner: TenantTransactionRunner, plans: PlanRepository, catalog: PlanCatalog, audit: AuditLogger = NO_AUDIT, now: () => Date = () => new Date()) {
    super(runner, plans, catalog, audit, now, 'active');
  }
}
