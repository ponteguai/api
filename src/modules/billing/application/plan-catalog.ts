import { currentPrice, planByPriceId, type Plan, type PlanPrice } from '../domain/plans';
import type { PlanCatalog } from './ports';

export const PLAN_CACHE_TTL_MS = 30_000;

/**
 * Reads the plans through `load` and keeps them for `ttlMs`. Writes made by this instance call `invalidate()` after they
 * commit, so they show immediately here; other instances catch up within the TTL (documented staleness). A load that was
 * already running when `invalidate()` was called is never cached, so a stale snapshot cannot outlive a write.
 */
export class CachedPlanCatalog implements PlanCatalog {
  private snapshot: { plans: Plan[]; expiresAt: number } | null = null;
  private generation = 0;
  private loading: Promise<Plan[]> | null = null;

  constructor(
    private readonly load: () => Promise<Plan[]>,
    private readonly ttlMs: number = PLAN_CACHE_TTL_MS,
    private readonly clock: () => number = Date.now,
  ) {}

  invalidate(): void {
    this.generation += 1;
    this.snapshot = null;
    this.loading = null;
  }

  private async plans(): Promise<Plan[]> {
    if (this.snapshot && this.snapshot.expiresAt > this.clock()) return this.snapshot.plans;
    if (this.loading) return this.loading;

    const generation = this.generation;
    const loading = this.load().then((plans) => {
      if (generation === this.generation) this.snapshot = { plans, expiresAt: this.clock() + this.ttlMs };
      return plans;
    });
    this.loading = loading;
    try {
      return await loading;
    } finally {
      if (this.loading === loading) this.loading = null;
    }
  }

  list(): Promise<Plan[]> {
    return this.plans();
  }

  async listActive(): Promise<Plan[]> {
    return (await this.plans()).filter((plan) => plan.status === 'active');
  }

  async getByKey(key: string): Promise<Plan | null> {
    return (await this.plans()).find((plan) => plan.key === key) ?? null;
  }

  async getDefault(): Promise<Plan> {
    const plan = (await this.plans()).find((candidate) => candidate.isDefault);
    if (!plan) throw new Error('billing_plans has no default plan');
    return plan;
  }

  async resolveByStripePriceId(priceId: string): Promise<Plan | null> {
    return planByPriceId(await this.plans(), priceId) ?? null;
  }

  currentPriceOf(plan: Plan): PlanPrice | null {
    return currentPrice(plan);
  }
}
