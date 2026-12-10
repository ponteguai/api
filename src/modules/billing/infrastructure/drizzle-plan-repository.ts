import { Inject, Injectable } from '@nestjs/common';
import { asc, desc, eq, inArray, isNotNull, and, sql } from 'drizzle-orm';
import * as schema from '../../../shared/infrastructure/persistence/schema';
import { ConflictError } from '../../../shared/domain/errors';
import { isUniqueViolation } from '../../../shared/infrastructure/persistence/pg-errors';
import { TenantDatabase } from '../../../shared/infrastructure/persistence/tenant-database';
import { CachedPlanCatalog } from '../application/plan-catalog';
import type { PlanRepository, SubscriberCount } from '../application/ports';
import type { Plan, PlanPrice, PlanPriceStatus, PlanStatus } from '../domain/plans';

const toPrice = (row: typeof schema.billingPlanPrices.$inferSelect): PlanPrice => ({
  id: row.id,
  stripePriceId: row.stripePriceId,
  amountCents: row.amountCents,
  status: row.status as PlanPriceStatus,
  createdAt: row.createdAt,
});

const toPlan = (row: typeof schema.billingPlans.$inferSelect, prices: PlanPrice[]): Plan => ({
  id: row.id,
  key: row.key,
  name: row.name,
  description: row.description,
  feeBps: row.feeBps,
  limits: {
    stores: row.limits.stores,
    members: row.limits.members,
    // A plan row without the newer limit keys stays unlimited in them (old data)
    channels: row.limits.channels ?? null,
    agents: row.limits.agents ?? null,
    aiRepliesPerMonth: row.limits.aiRepliesPerMonth ?? null,
    designRunsPerMonth: row.limits.designRunsPerMonth ?? null,
  },
  trialDays: row.trialDays,
  isDefault: row.isDefault,
  status: row.status as PlanStatus,
  sortOrder: row.sortOrder,
  stripeProductId: row.stripeProductId,
  prices,
});

/** Current price first, then the retired ones, newest first. */
const byPriceOrder = (a: PlanPrice, b: PlanPrice): number =>
  a.status === b.status ? b.createdAt.getTime() - a.createdAt.getTime() : a.status === 'current' ? -1 : 1;

/** Reads work in any scope (plans are readable by everyone); writes need the system scope (RLS). */
@Injectable()
export class DrizzlePlanRepository implements PlanRepository {
  constructor(@Inject(TenantDatabase) private readonly db: TenantDatabase) {}

  private async hydrate(rows: (typeof schema.billingPlans.$inferSelect)[]): Promise<Plan[]> {
    if (rows.length === 0) return [];
    const priceRows = await this.db.tx
      .select()
      .from(schema.billingPlanPrices)
      .where(
        inArray(
          schema.billingPlanPrices.planId,
          rows.map((row) => row.id),
        ),
      );
    return rows.map((row) =>
      toPlan(
        row,
        priceRows
          .filter((price) => price.planId === row.id)
          .map(toPrice)
          .sort(byPriceOrder),
      ),
    );
  }

  async listAll(): Promise<Plan[]> {
    const rows = await this.db.tx.select().from(schema.billingPlans).orderBy(asc(schema.billingPlans.sortOrder), asc(schema.billingPlans.key));
    return this.hydrate(rows);
  }

  async findById(id: string): Promise<Plan | null> {
    const rows = await this.db.tx.select().from(schema.billingPlans).where(eq(schema.billingPlans.id, id)).limit(1);
    return (await this.hydrate(rows))[0] ?? null;
  }

  async findByKey(key: string): Promise<Plan | null> {
    const rows = await this.db.tx.select().from(schema.billingPlans).where(eq(schema.billingPlans.key, key)).limit(1);
    return (await this.hydrate(rows))[0] ?? null;
  }

  async insert(plan: Plan): Promise<void> {
    try {
      await this.insertRows(plan);
    } catch (error) {
      if (isUniqueViolation(error)) throw new ConflictError('a plan with this key, or one of these Stripe prices, already exists');
      throw error;
    }
  }

  private async insertRows(plan: Plan): Promise<void> {
    await this.db.tx.insert(schema.billingPlans).values({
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
    });
    for (const price of plan.prices) {
      await this.db.tx.insert(schema.billingPlanPrices).values({
        id: price.id,
        planId: plan.id,
        stripePriceId: price.stripePriceId,
        amountCents: price.amountCents,
        status: price.status,
        createdAt: price.createdAt,
        retiredAt: price.status === 'retired' ? price.createdAt : null,
      });
    }
  }

  async update(id: string, patch: Parameters<PlanRepository['update']>[1], now: Date): Promise<void> {
    await this.db.tx
      .update(schema.billingPlans)
      .set({ ...patch, updatedAt: now })
      .where(eq(schema.billingPlans.id, id));
  }

  async addPrice(planId: string, price: PlanPrice, now: Date): Promise<void> {
    try {
      await this.retireAndInsertPrice(planId, price, now);
    } catch (error) {
      if (isUniqueViolation(error)) throw new ConflictError('this Stripe price already belongs to a plan');
      throw error;
    }
  }

  private async retireAndInsertPrice(planId: string, price: PlanPrice, now: Date): Promise<void> {
    await this.db.tx
      .update(schema.billingPlanPrices)
      .set({ status: 'retired', retiredAt: now })
      .where(and(eq(schema.billingPlanPrices.planId, planId), eq(schema.billingPlanPrices.status, 'current')));
    await this.db.tx.insert(schema.billingPlanPrices).values({
      id: price.id,
      planId,
      stripePriceId: price.stripePriceId,
      amountCents: price.amountCents,
      status: 'current',
      createdAt: price.createdAt,
    });
    await this.db.tx.update(schema.billingPlans).set({ updatedAt: now }).where(eq(schema.billingPlans.id, planId));
  }

  async subscriberCounts(): Promise<SubscriberCount[]> {
    const { subscriptions } = schema;
    const rows = await this.db.tx
      .select({ planKey: subscriptions.planKey, stripePriceId: subscriptions.stripePriceId, count: sql<string>`count(*)` })
      .from(subscriptions)
      .where(and(isNotNull(subscriptions.planKey), inArray(subscriptions.status, ['trialing', 'active', 'past_due'])))
      .groupBy(subscriptions.planKey, subscriptions.stripePriceId)
      .orderBy(desc(sql`count(*)`));
    return rows.map((row) => ({ planKey: row.planKey!, stripePriceId: row.stripePriceId, count: Number(row.count) }));
  }
}

/** The catalog the whole API reads plans from: a 30 s cache over the repository, loaded in whatever scope is active. */
export function createDrizzlePlanCatalog(db: TenantDatabase, repository: PlanRepository, ttlMs?: number): CachedPlanCatalog {
  return new CachedPlanCatalog(() => db.inAnyScope(() => repository.listAll()), ttlMs);
}
