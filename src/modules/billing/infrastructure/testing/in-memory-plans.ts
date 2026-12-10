import { createHash } from 'node:crypto';
import { ConflictError } from '../../../../shared/domain/errors';
import { CachedPlanCatalog } from '../../application/plan-catalog';
import type { PlanRepository, SubscriberCount } from '../../application/ports';
import type { Plan, PlanLimits, PlanPrice } from '../../domain/plans';
import { NO_LIMITS } from '../../domain/plans';

/** A valid, stable uuid per key. */
const uuidFor = (key: string): string => {
  const hex = createHash('sha1').update(key).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

/** Limits where only the given ones are set; the rest are unlimited. */
export const limitsFixture = (limits: Partial<PlanLimits> = {}): PlanLimits => ({ ...NO_LIMITS, ...limits });

/** A plan with sensible defaults, for tests and fakes. `limits` may be partial: what is not given is unlimited. */
export function planFixture(key: string, overrides: Omit<Partial<Plan>, 'limits'> & { limits?: Partial<PlanLimits> } = {}): Plan {
  return {
    id: uuidFor(key),
    key,
    name: key.charAt(0).toUpperCase() + key.slice(1),
    description: null,
    feeBps: 0,
    trialDays: 0,
    isDefault: false,
    status: 'active',
    sortOrder: 0,
    stripeProductId: null,
    prices: [],
    ...overrides,
    limits: limitsFixture(overrides.limits),
  };
}

export function priceFixture(stripePriceId: string, amountCents: number, overrides: Partial<PlanPrice> = {}): PlanPrice {
  return { id: `pp_${stripePriceId}`, stripePriceId, amountCents, status: 'current', createdAt: new Date('2026-01-01T00:00:00Z'), ...overrides };
}

/** The catalog most billing tests use: a limited default plan and two paid ones. */
export const TEST_PLANS: Plan[] = [
  planFixture('free', { isDefault: true, name: 'Free', feeBps: 300, limits: { stores: 1, members: 2 } }),
  planFixture('pro', { name: 'Pro', feeBps: 100, limits: { stores: 5, members: 10 }, sortOrder: 1, prices: [priceFixture('price_pro', 19_900)] }),
  planFixture('scale', { name: 'Scale', feeBps: 50, limits: { stores: null, members: null }, sortOrder: 2, prices: [priceFixture('price_scale', 79_900)] }),
];

/** Plans kept in memory with the repository's semantics (unique keys and prices, one current price). */
export class InMemoryPlanRepository implements PlanRepository {
  plans: Plan[];
  counts: SubscriberCount[] = [];
  loads = 0;

  constructor(plans: readonly Plan[] = TEST_PLANS) {
    this.plans = structuredClone([...plans]);
  }

  async listAll(): Promise<Plan[]> {
    this.loads += 1;
    return structuredClone([...this.plans].sort((a, b) => a.sortOrder - b.sortOrder || a.key.localeCompare(b.key)));
  }

  async findById(id: string): Promise<Plan | null> {
    return structuredClone(this.plans.find((plan) => plan.id === id) ?? null);
  }

  async findByKey(key: string): Promise<Plan | null> {
    return structuredClone(this.plans.find((plan) => plan.key === key) ?? null);
  }

  async insert(plan: Plan): Promise<void> {
    const prices = new Set(this.plans.flatMap((existing) => existing.prices.map((price) => price.stripePriceId)));
    if (this.plans.some((existing) => existing.key === plan.key) || plan.prices.some((price) => prices.has(price.stripePriceId))) {
      throw new ConflictError('a plan with this key, or one of these Stripe prices, already exists');
    }
    this.plans.push(structuredClone(plan));
  }

  async update(id: string, patch: Parameters<PlanRepository['update']>[1]): Promise<void> {
    const plan = this.plans.find((candidate) => candidate.id === id);
    if (plan) Object.assign(plan, patch);
  }

  async addPrice(planId: string, price: PlanPrice): Promise<void> {
    const plan = this.plans.find((candidate) => candidate.id === planId)!;
    for (const existing of plan.prices) if (existing.status === 'current') existing.status = 'retired';
    plan.prices.unshift({ ...price, status: 'current' });
  }

  async subscriberCounts(): Promise<SubscriberCount[]> {
    return [...this.counts];
  }
}

/** A cached catalog over an in-memory repository: edit `repository.plans`, then `catalog.invalidate()` (or wait for the TTL). */
export function testCatalog(plans: readonly Plan[] = TEST_PLANS, ttlMs?: number, clock?: () => number) {
  const repository = new InMemoryPlanRepository(plans);
  const catalog = new CachedPlanCatalog(() => repository.listAll(), ttlMs, clock);
  return { repository, catalog };
}
