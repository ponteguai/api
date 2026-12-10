import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, gt, isNull, max, ne, notExists, gte, lt, sql } from 'drizzle-orm';
import * as schema from '../../../shared/infrastructure/persistence/schema';
import { TenantDatabase } from '../../../shared/infrastructure/persistence/tenant-database';
import type { FeeWindow } from '../domain/fees';
import type { Subscription, SubscriptionStatus } from '../domain/subscription';
import type { FeePeriod, FeePeriodRepository, RevenueRepository, SubscriptionRepository, UsageRepository } from '../application/ports';
import type { TenantNames } from '../application/billing-use-cases';

const toSubscription = (row: typeof schema.subscriptions.$inferSelect): Subscription => ({
  ...row,
  status: row.status as SubscriptionStatus,
});

@Injectable()
export class DrizzleSubscriptionRepository implements SubscriptionRepository {
  constructor(@Inject(TenantDatabase) private readonly db: TenantDatabase) {}

  async find(): Promise<Subscription | null> {
    const [row] = await this.db.tx.select().from(schema.subscriptions).limit(1);
    return row ? toSubscription(row) : null;
  }

  async findForUpdate(): Promise<Subscription | null> {
    const [row] = await this.db.tx.select().from(schema.subscriptions).limit(1).for('update');
    return row ? toSubscription(row) : null;
  }

  async insertIfAbsent(subscription: Subscription): Promise<void> {
    await this.db.tx
      .insert(schema.subscriptions)
      .values({ ...subscription })
      .onConflictDoNothing({ target: schema.subscriptions.tenantId });
  }

  async update(subscription: Subscription): Promise<void> {
    await this.db.tx
      .update(schema.subscriptions)
      .set({
        stripeSubscriptionId: subscription.stripeSubscriptionId,
        planKey: subscription.planKey,
        stripePriceId: subscription.stripePriceId,
        status: subscription.status,
        currency: subscription.currency,
        startedAt: subscription.startedAt,
        currentPeriodStart: subscription.currentPeriodStart,
        currentPeriodEnd: subscription.currentPeriodEnd,
        cancelAtPeriodEnd: subscription.cancelAtPeriodEnd,
        finalSettledAt: subscription.finalSettledAt,
        updatedAt: subscription.updatedAt,
      })
      .where(eq(schema.subscriptions.id, subscription.id));
  }

  // Visible across tenants only in the system scope (policy subscriptions_system_read)
  async findByCustomerId(customerId: string): Promise<Subscription | null> {
    const [row] = await this.db.tx.select().from(schema.subscriptions).where(eq(schema.subscriptions.stripeCustomerId, customerId)).limit(1);
    return row ? toSubscription(row) : null;
  }
}

const toFeePeriod = (row: typeof schema.billingFeePeriods.$inferSelect): FeePeriod => ({
  ...row,
  kind: row.kind as FeePeriod['kind'],
  status: row.status as FeePeriod['status'],
});

@Injectable()
export class DrizzleFeePeriodRepository implements FeePeriodRepository {
  constructor(@Inject(TenantDatabase) private readonly db: TenantDatabase) {}

  async exists(stripeInvoiceId: string): Promise<boolean> {
    const rows = await this.db.tx
      .select({ id: schema.billingFeePeriods.id })
      .from(schema.billingFeePeriods)
      .where(eq(schema.billingFeePeriods.stripeInvoiceId, stripeInvoiceId))
      .limit(1);
    return rows.length > 0;
  }

  async insert(period: FeePeriod): Promise<void> {
    await this.db.tx.insert(schema.billingFeePeriods).values({ ...period });
  }

  async lastPeriodEnd(): Promise<Date | null> {
    const [row] = await this.db.tx.select({ value: max(schema.billingFeePeriods.periodEnd) }).from(schema.billingFeePeriods);
    // max() over a timestamptz comes back as a string
    return row?.value ? new Date(row.value) : null;
  }

  async markPaid(stripeInvoiceId: string, now: Date): Promise<boolean> {
    const rows = await this.db.tx
      .update(schema.billingFeePeriods)
      .set({ status: 'paid', updatedAt: now })
      .where(and(eq(schema.billingFeePeriods.stripeInvoiceId, stripeInvoiceId), eq(schema.billingFeePeriods.status, 'invoiced')))
      .returning({ id: schema.billingFeePeriods.id });
    return rows.length > 0;
  }

  async list(limit: number): Promise<FeePeriod[]> {
    const rows = await this.db.tx
      .select()
      .from(schema.billingFeePeriods)
      .orderBy(desc(schema.billingFeePeriods.periodEnd))
      .limit(limit);
    return rows.map(toFeePeriod);
  }
}

@Injectable()
export class DrizzleRevenueRepository implements RevenueRepository {
  constructor(@Inject(TenantDatabase) private readonly db: TenantDatabase) {}

  async paidRevenue(window: FeeWindow): Promise<number> {
    const { orders, payments } = schema;
    const refunded = this.db.tx
      .select({ one: sql`1` })
      .from(payments)
      .where(and(eq(payments.orderId, orders.id), eq(payments.status, 'refunded')));
    // What the buyer kept: total minus what was refunded; fully refunded and cancelled orders count for nothing, and neither do
    // test orders (placed while the store's gateway key was a sandbox key): they never enter the platform fee base
    const [row] = await this.db.tx
      .select({ total: sql<string>`coalesce(sum(${orders.totalCents} - ${orders.refundedCents}), 0)` })
      .from(orders)
      .where(
        and(
          gte(orders.paidAt, window.start),
          lt(orders.paidAt, window.end),
          eq(orders.isTest, false),
          ne(orders.status, 'cancelled'),
          sql`${orders.refundedCents} < ${orders.totalCents}`,
          notExists(refunded),
        ),
      );
    const total = Number(row?.total ?? 0);
    if (!Number.isSafeInteger(total)) throw new Error('revenue overflows the safe integer range');
    return total;
  }
}

@Injectable()
export class DrizzleUsageRepository implements UsageRepository {
  constructor(@Inject(TenantDatabase) private readonly db: TenantDatabase) {}

  async lockTenant(): Promise<void> {
    await this.db.tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('entitlements:' || current_setting('app.tenant_id'), 0))`);
  }

  async countStores(): Promise<number> {
    const [row] = await this.db.tx.select({ value: sql<string>`count(*)` }).from(schema.stores);
    return Number(row?.value ?? 0);
  }

  async countMembers(): Promise<number> {
    const [row] = await this.db.tx.select({ value: sql<string>`count(*)` }).from(schema.memberships);
    return Number(row?.value ?? 0);
  }

  async countPendingInvitations(now: Date): Promise<number> {
    const { invitations } = schema;
    const [row] = await this.db.tx
      .select({ value: sql<string>`count(*)` })
      .from(invitations)
      .where(and(isNull(invitations.acceptedAt), isNull(invitations.revokedAt), gt(invitations.expiresAt, now)));
    return Number(row?.value ?? 0);
  }

  async countChannels(): Promise<number> {
    const [row] = await this.db.tx.select({ value: sql<string>`count(*)` }).from(schema.channels);
    return Number(row?.value ?? 0);
  }

  async countAgents(): Promise<number> {
    const [row] = await this.db.tx.select({ value: sql<string>`count(*)` }).from(schema.agents);
    return Number(row?.value ?? 0);
  }

  async countAgentReplies(since: Date): Promise<number> {
    const { messages } = schema;
    const [row] = await this.db.tx
      .select({ value: sql<string>`count(*)` })
      .from(messages)
      .where(and(eq(messages.direction, 'out'), eq(messages.sender, 'agent'), gte(messages.createdAt, since)));
    return Number(row?.value ?? 0);
  }

  async countDesignRuns(since: Date): Promise<number> {
    const [row] = await this.db.tx.select({ value: sql<string>`count(*)` }).from(schema.designRuns).where(gte(schema.designRuns.createdAt, since));
    return Number(row?.value ?? 0);
  }

  async recordDesignRun(tenantId: string, storeId: string, now: Date): Promise<void> {
    await this.db.tx.insert(schema.designRuns).values({ tenantId, storeId, createdAt: now });
  }
}

@Injectable()
export class DrizzleTenantNames implements TenantNames {
  constructor(@Inject(TenantDatabase) private readonly db: TenantDatabase) {}

  async findName(tenantId: string): Promise<string | null> {
    const [row] = await this.db.tx.select({ name: schema.tenants.name }).from(schema.tenants).where(eq(schema.tenants.id, tenantId));
    return row?.name ?? null;
  }
}
