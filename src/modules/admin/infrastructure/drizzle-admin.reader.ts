import { Inject, Injectable } from '@nestjs/common';
import { sql, type SQL } from 'drizzle-orm';
import { ConflictError } from '../../../shared/domain/errors';
import { isUniqueViolation } from '../../../shared/infrastructure/persistence/pg-errors';
import { TenantDatabase } from '../../../shared/infrastructure/persistence/tenant-database';
import { defaultPlan, legacyPrice, priceOf, usageMonthStart, type Plan } from '../../billing/domain/plans';
import { resolvePlan, type PlanGrant, type PlanSource } from '../../billing/domain/plan-grant';
import type { SubscriptionStatus } from '../../billing/domain/subscription';
import type {
  AdminAiJob,
  AdminDomain,
  AdminFeePeriod,
  AdminListInput,
  AdminOverview,
  AdminReader,
  AdminRefund,
  AdminTenantDetail,
  AdminTenantRow,
  TenantOwnUsage,
  TenantStatus,
} from '../application/admin';

type Row = Record<string, unknown>;

const num = (value: unknown): number => {
  const parsed = Number(value ?? 0);
  if (!Number.isSafeInteger(parsed)) throw new Error('aggregate overflows the safe integer range');
  return parsed;
};
const date = (value: unknown): Date | null => (value === null || value === undefined ? null : new Date(value as string | number | Date));
const text = (value: unknown): string | null => (typeof value === 'string' ? value : null);
const asStatus = (value: unknown): TenantStatus => (value === 'suspended' ? 'suspended' : 'active');

const toPlanGrant = (row: Row): PlanGrant => ({
  id: String(row.id),
  tenantId: String(row.tenant_id),
  planKey: String(row.plan_key),
  reason: String(row.reason),
  grantedBy: String(row.granted_by),
  startsAt: date(row.starts_at)!,
  expiresAt: date(row.expires_at),
  revokedAt: date(row.revoked_at),
  revokedBy: text(row.revoked_by),
  createdAt: date(row.created_at)!,
});

const textList = (values: readonly string[]): SQL => (values.length === 0 ? sql`''` : sql.join(values.map((value) => sql`${value}`), sql`, `));

/** At most one: a tenant has at most one open (not revoked) grant. Joins as `g` next to `tn` (tenants). */
export const ACTIVE_GRANT_JOIN = sql`left join plan_grants g on g.tenant_id = tn.id and g.revoked_at is null and g.starts_at <= now() and (g.expires_at is null or g.expires_at > now())`;

/**
 * The plan a tenant gets (same precedence as `resolvePlan`): an active grant of a known non-default plan, else its paid plan
 * while the subscription is entitled (trialing, active, past_due), otherwise the default plan. Needs `g` and `s` joined.
 */
export const effectivePlanKey = (plans: readonly Plan[]): SQL => {
  const paid = plans.filter((plan) => !plan.isDefault).map((plan) => plan.key);
  return sql`case when g.plan_key in (${textList(paid)}) then g.plan_key
    when s.status in ('trialing', 'active', 'past_due') and s.plan_key in (${textList(paid)}) then s.plan_key else ${defaultPlan(plans).key} end`;
};

const planSource = (plans: readonly Plan[]): SQL => {
  const paid = plans.filter((plan) => !plan.isDefault).map((plan) => plan.key);
  return sql`case when g.plan_key in (${textList(paid)}) then 'grant'
    when s.status in ('trialing', 'active', 'past_due') and s.plan_key in (${textList(paid)}) then 'subscription' else 'default' end`;
};

const asPlanSource = (value: unknown): PlanSource => (value === 'grant' || value === 'subscription' ? value : 'default');

const toAiJob = (row: Row): AdminAiJob => ({
  id: String(row.id),
  tenantId: String(row.tenant_id),
  conversationId: String(row.conversation_id),
  status: String(row.status),
  attempts: num(row.attempts),
  maxAttempts: num(row.max_attempts),
  lastError: text(row.last_error),
  updatedAt: date(row.updated_at)!,
});

/**
 * Every query here runs in the system scope (set by the use case), reads through the narrow `*_system_read` policies and
 * returns aggregates or short lists: the admin API shows how a tenant is doing, not its customers or orders.
 */
@Injectable()
export class DrizzleAdminReader implements AdminReader {
  constructor(@Inject(TenantDatabase) private readonly db: TenantDatabase) {}

  private async rows(query: SQL): Promise<Row[]> {
    return (await this.db.tx.execute(query)).rows;
  }

  /** Runs the queries one after the other: a transaction owns a single connection, which must not be fed in parallel. */
  private async inSequence<T extends readonly unknown[]>(...queries: { [K in keyof T]: () => Promise<T[K]> }): Promise<T> {
    const results: unknown[] = [];
    for (const query of queries) results.push(await query());
    return results as unknown as T;
  }

  async overview(plans: readonly Plan[]): Promise<AdminOverview> {
    const [statusRows, planRows, money, orders, jobs, domains, fees] = await this.inSequence(
      () => this.rows(sql`select status, count(*)::int as n from tenants group by status`),
      () => this.rows(sql`select ${effectivePlanKey(plans)} as plan_key, count(*)::int as n from tenants tn left join subscriptions s on s.tenant_id = tn.id ${ACTIVE_GRANT_JOIN} group by 1`),
      () => this.rows(sql`
        select
          (select coalesce(sum(total_cents - refunded_cents), 0)::text from orders
            where paid_at >= now() - interval '30 days' and not is_test and status <> 'cancelled' and refunded_cents < total_cents) as gmv,
          (select coalesce(sum(fee_cents), 0)::text from billing_fee_periods where created_at >= now() - interval '30 days') as fees`),
      () => this.rows(sql`
        select count(*) filter (where created_at >= now() - interval '24 hours' and not is_test)::int as d1,
               count(*) filter (where created_at >= now() - interval '7 days' and not is_test)::int as d7,
               count(*) filter (where is_test)::int as t7
        from orders where created_at >= now() - interval '7 days'`),
      () => this.rows(sql`select status, count(*)::int as n from ai_jobs where status in ('dead', 'failed') group by status`),
      () => this.rows(sql`select status, count(*)::int as n from store_domains where status in ('pending', 'failed') group by status`),
      () => this.rows(sql`select count(*)::int as n from billing_fee_periods where status = 'invoiced' and period_end < now() - interval '14 days'`),
    );
    const byStatus: Record<TenantStatus, number> = { active: 0, suspended: 0 };
    for (const row of statusRows) byStatus[asStatus(row.status)] += num(row.n);
    const byPlan = planRows.map((row) => {
      const plan = plans.find((candidate) => candidate.key === row.plan_key) ?? defaultPlan(plans);
      return { planKey: plan.key, planName: plan.name, count: num(row.n) };
    });

    // MRR: tenants on an `active` paid subscription x the price they actually subscribed to (grandfathered prices
    // included); rows that predate subscriptions.stripe_price_id count at the plan's current price
    const activeRows = await this.rows(sql`select plan_key, stripe_price_id, count(*)::int as n from subscriptions where status = 'active' and plan_key is not null group by plan_key, stripe_price_id`);
    const mrrCents = activeRows.reduce((sum, row) => {
      const plan = plans.find((candidate) => candidate.key === row.plan_key && !candidate.isDefault);
      const price = plan ? ((typeof row.stripe_price_id === 'string' ? priceOf(plan, row.stripe_price_id) : undefined) ?? legacyPrice(plan)) : null;
      return sum + (price ? price.amountCents * num(row.n) : 0);
    }, 0);
    const jobCount = (status: string) => num(jobs.find((row) => row.status === status)?.n);
    const domainCount = (status: string) => num(domains.find((row) => row.status === status)?.n);
    return {
      generatedAt: new Date(),
      tenants: { total: byStatus.active + byStatus.suspended, byStatus, byPlan },
      mrrCents,
      gmv30dCents: num(money[0]?.gmv),
      feesInvoiced30dCents: num(money[0]?.fees),
      orders: { last24h: num(orders[0]?.d1), last7d: num(orders[0]?.d7), testLast7d: num(orders[0]?.t7) },
      aiJobs: { dead: jobCount('dead'), failed: jobCount('failed') },
      domains: { pending: domainCount('pending'), failed: domainCount('failed') },
      feePeriodsOverdue: num(fees[0]?.n),
    };
  }

  async listTenants(filter: { q?: string; status?: TenantStatus; planKey?: string }, paging: AdminListInput, plans: readonly Plan[]): Promise<{ items: AdminTenantRow[]; total: number }> {
    const like = filter.q ? `%${filter.q.replace(/[\\%_]/g, (char) => `\\${char}`)}%` : null;
    const rows = await this.rows(sql`
      with t as (
        select tn.id, tn.name, tn.status, tn.created_at, ${effectivePlanKey(plans)} as plan_key, ${planSource(plans)} as plan_source,
          g.expires_at as grant_expires_at, coalesce(s.status, 'none') as subscription_status,
          (select count(*) from stores st where st.tenant_id = tn.id)::int as stores,
          (select count(*) from memberships m where m.tenant_id = tn.id)::int as members,
          greatest(
            (select max(o.created_at) from orders o where o.tenant_id = tn.id),
            (select max(a.occurred_at) from audit_logs a where a.tenant_id = tn.id and a.actor_type = 'user')
          ) as last_activity_at
        from tenants tn left join subscriptions s on s.tenant_id = tn.id ${ACTIVE_GRANT_JOIN}
        where ${filter.status ? sql`tn.status = ${filter.status}` : sql`true`}
          and ${like ? sql`(tn.name ilike ${like} escape '\\' or tn.id::text = ${filter.q ?? ''})` : sql`true`}
      )
      select *, count(*) over ()::int as total from t
      where ${filter.planKey ? sql`plan_key = ${filter.planKey}` : sql`true`}
      order by created_at desc, id
      limit ${paging.limit} offset ${paging.offset}`);
    const items = rows.map((row): AdminTenantRow => {
      const plan = plans.find((candidate) => candidate.key === row.plan_key) ?? defaultPlan(plans);
      return {
        id: String(row.id),
        name: String(row.name),
        status: asStatus(row.status),
        planKey: plan.key,
        planName: plan.name,
        planSource: plan.isDefault ? 'default' : asPlanSource(row.plan_source),
        grantExpiresAt: row.plan_source === 'grant' ? date(row.grant_expires_at) : null,
        subscriptionStatus: String(row.subscription_status),
        stores: num(row.stores),
        members: num(row.members),
        createdAt: date(row.created_at)!,
        lastActivityAt: date(row.last_activity_at),
      };
    });
    if (items.length > 0) return { items, total: num(rows[0]!.total) };
    // A page past the end (or no match at all): count separately so X-Total-Count stays truthful
    const [count] = await this.rows(sql`
      select count(*)::int as n from tenants tn left join subscriptions s on s.tenant_id = tn.id ${ACTIVE_GRANT_JOIN}
      where ${filter.status ? sql`tn.status = ${filter.status}` : sql`true`}
        and ${like ? sql`(tn.name ilike ${like} escape '\\' or tn.id::text = ${filter.q ?? ''})` : sql`true`}
        and ${filter.planKey ? sql`${effectivePlanKey(plans)} = ${filter.planKey}` : sql`true`}`);
    return { items, total: num(count?.n) };
  }

  async tenantStatus(tenantId: string): Promise<TenantStatus | null> {
    const [row] = await this.rows(sql`select status from tenants where id = ${tenantId}::uuid`);
    return row ? asStatus(row.status) : null;
  }

  /** Counts of tables a system scope cannot see (agents, messages, design runs): call it in the tenant's own scope. */
  async tenantOwnUsage(tenantId: string): Promise<TenantOwnUsage> {
    const monthStart = usageMonthStart(new Date());
    const [row] = await this.rows(sql`
      select (select count(*) from agents where tenant_id = ${tenantId}::uuid)::int as agents,
             (select count(*) from messages where tenant_id = ${tenantId}::uuid and direction = 'out' and sender = 'agent' and created_at >= ${monthStart}::timestamptz)::int as replies,
             (select count(*) from design_runs where tenant_id = ${tenantId}::uuid and created_at >= ${monthStart}::timestamptz)::int as runs`);
    return { agents: num(row?.agents), aiReplies: num(row?.replies), designRuns: num(row?.runs) };
  }

  async tenantDetail(tenantId: string, plans: readonly Plan[]): Promise<Omit<AdminTenantDetail, 'recentAudit'> | null> {
    const [tenant] = await this.rows(sql`select id, name, status, created_at, suspended_reason, suspended_at, suspended_by from tenants where id = ${tenantId}::uuid`);
    if (!tenant) return null;
    const [members, stores, domains, [subscription], gmv, [activity], jobs, [pending], credentials, testCounts, [channelCount], [grantRow]] = await this.inSequence(
      () => this.rows(sql`
        select m.user_id, m.role, m.created_at, u.email, u.name from memberships m left join users u on u.id = m.user_id
        where m.tenant_id = ${tenantId}::uuid order by m.created_at`),
      () => this.rows(sql`select id, name, slug, status, created_at from stores where tenant_id = ${tenantId}::uuid order by created_at`),
      () => this.rows(sql`select store_id, hostname, status from store_domains where tenant_id = ${tenantId}::uuid order by hostname`),
      () => this.rows(sql`select status, plan_key, current_period_end, cancel_at_period_end from subscriptions where tenant_id = ${tenantId}::uuid`),
      () => this.rows(sql`
        select to_char(date_trunc('month', paid_at), 'YYYY-MM') as month, coalesce(sum(total_cents - refunded_cents), 0)::text as gmv, count(*)::int as orders
        from orders
        where tenant_id = ${tenantId}::uuid and paid_at >= date_trunc('month', now()) - interval '5 months' and not is_test and status <> 'cancelled' and refunded_cents < total_cents
        group by 1 order by 1`),
      () => this.rows(sql`
        select greatest((select max(created_at) from orders where tenant_id = ${tenantId}::uuid),
                        (select max(occurred_at) from audit_logs where tenant_id = ${tenantId}::uuid and actor_type = 'user')) as last_activity_at`),
      () => this.rows(sql`select status, count(*)::int as n from ai_jobs where tenant_id = ${tenantId}::uuid group by status`),
      () => this.rows(sql`select count(*)::int as n from invitations where tenant_id = ${tenantId}::uuid and accepted_at is null and revoked_at is null and expires_at > now()`),
      () => this.rows(sql`select store_id, mode from payment_credentials where tenant_id = ${tenantId}::uuid and provider = 'pagarme'`),
      () => this.rows(sql`select store_id, count(*)::int as n from orders where tenant_id = ${tenantId}::uuid and is_test group by store_id`),
      () => this.rows(sql`select count(*)::int as n from channels where tenant_id = ${tenantId}::uuid`),
      () => this.rows(sql`
        select id, tenant_id, plan_key, reason, granted_by, starts_at, expires_at, revoked_at, revoked_by, created_at
        from plan_grants where tenant_id = ${tenantId}::uuid and revoked_at is null`),
    );

    const resolved = resolvePlan(
      subscription ? { status: String(subscription.status) as SubscriptionStatus, planKey: text(subscription.plan_key) } : null,
      grantRow ? toPlanGrant(grantRow) : null,
      plans,
      new Date(),
    );
    const effective = resolved.plan;
    const months: { month: string; gmvCents: number; orders: number }[] = [];
    const now = new Date();
    for (let back = 5; back >= 0; back -= 1) {
      const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1));
      const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
      const found = gmv.find((row) => row.month === key);
      months.push({ month: key, gmvCents: num(found?.gmv), orders: num(found?.orders) });
    }
    return {
      tenant: {
        id: String(tenant.id),
        name: String(tenant.name),
        status: asStatus(tenant.status),
        createdAt: date(tenant.created_at)!,
        suspendedReason: text(tenant.suspended_reason),
        suspendedAt: date(tenant.suspended_at),
        suspendedBy: text(tenant.suspended_by),
      },
      members: members.map((row) => ({ userId: String(row.user_id), role: String(row.role), email: text(row.email), name: text(row.name), joinedAt: date(row.created_at)! })),
      stores: stores.map((row) => {
        const mode = credentials.find((credential) => credential.store_id === row.id)?.mode;
        return {
          id: String(row.id),
          name: String(row.name),
          slug: String(row.slug),
          status: String(row.status),
          createdAt: date(row.created_at)!,
          paymentsMode: mode === 'test' ? ('test' as const) : mode === 'live' ? ('live' as const) : ('none' as const),
          testOrders: num(testCounts.find((count) => count.store_id === row.id)?.n),
          domains: domains.filter((domain) => domain.store_id === row.id).map((domain) => ({ hostname: String(domain.hostname), status: String(domain.status) })),
        };
      }),
      subscription: subscription
        ? { status: String(subscription.status), planKey: text(subscription.plan_key), currentPeriodEnd: date(subscription.current_period_end), cancelAtPeriodEnd: subscription.cancel_at_period_end === true }
        : null,
      plan: { key: effective.key, name: effective.name, source: resolved.source },
      planGrant: resolved.grant
        ? {
            id: resolved.grant.id,
            planKey: resolved.grant.planKey,
            planName: effective.name,
            reason: resolved.grant.reason,
            grantedBy: resolved.grant.grantedBy,
            startsAt: resolved.grant.startsAt,
            expiresAt: resolved.grant.expiresAt,
            createdAt: resolved.grant.createdAt,
          }
        : null,
      usage: {
        stores: { used: stores.length, limit: effective.limits.stores },
        members: { used: members.length + num(pending?.n), limit: effective.limits.members },
        channels: { used: num(channelCount?.n), limit: effective.limits.channels },
        // Filled by GetAdminTenant from tenantOwnUsage: these tables are visible only in the tenant's own scope
        agents: { used: 0, limit: effective.limits.agents },
        aiReplies: { used: 0, limit: effective.limits.aiRepliesPerMonth },
        designRuns: { used: 0, limit: effective.limits.designRunsPerMonth },
      },
      gmvByMonth: months,
      testOrders: testCounts.reduce((sum, row) => sum + num(row.n), 0),
      lastActivityAt: date(activity?.last_activity_at),
      aiJobs: Object.fromEntries(jobs.map((row) => [String(row.status), num(row.n)])),
    };
  }

  async suspend(tenantId: string, reason: string, by: string, now: Date): Promise<boolean> {
    const rows = await this.rows(sql`
      update tenants set status = 'suspended', suspended_reason = ${reason}, suspended_at = ${now}::timestamptz, suspended_by = ${by}
      where id = ${tenantId}::uuid and status = 'active' returning id`);
    return rows.length > 0;
  }

  async unsuspend(tenantId: string): Promise<boolean> {
    const rows = await this.rows(sql`
      update tenants set status = 'active', suspended_reason = null, suspended_at = null, suspended_by = null
      where id = ${tenantId}::uuid and status = 'suspended' returning id`);
    return rows.length > 0;
  }

  async listAiJobs(filter: { status: 'dead' | 'failed' }, paging: AdminListInput): Promise<{ items: AdminAiJob[]; total: number }> {
    const rows = await this.rows(sql`
      select id, tenant_id, conversation_id, status, attempts, max_attempts, last_error, updated_at from ai_jobs
      where status = ${filter.status} order by updated_at desc, id limit ${paging.limit} offset ${paging.offset}`);
    const [count] = await this.rows(sql`select count(*)::int as n from ai_jobs where status = ${filter.status}`);
    return { items: rows.map(toAiJob), total: num(count?.n) };
  }

  async retryAiJob(jobId: string, now: Date): Promise<AdminAiJob | null> {
    try {
      const rows = await this.rows(sql`
        update ai_jobs set status = 'queued', attempts = 0, run_after = ${now}::timestamptz, last_error = null, locked_by = null, locked_at = null, updated_at = ${now}::timestamptz
        where id = ${jobId}::uuid and status in ('dead', 'failed')
        returning id, tenant_id, conversation_id, status, attempts, max_attempts, last_error, updated_at`);
      return rows[0] ? toAiJob(rows[0]) : null;
    } catch (error) {
      if (isUniqueViolation(error)) throw new ConflictError('this conversation already has a queued AI job');
      throw error;
    }
  }

  async listDomains(filter: { status?: string }, paging: AdminListInput): Promise<{ items: AdminDomain[]; total: number }> {
    const where = filter.status ? sql`status = ${filter.status}` : sql`status in ('pending', 'failed')`;
    const rows = await this.rows(sql`
      select id, tenant_id, store_id, hostname, status, last_error, updated_at from store_domains
      where ${where} order by updated_at desc, id limit ${paging.limit} offset ${paging.offset}`);
    const [count] = await this.rows(sql`select count(*)::int as n from store_domains where ${where}`);
    return {
      items: rows.map((row) => ({
        id: String(row.id),
        tenantId: String(row.tenant_id),
        storeId: String(row.store_id),
        hostname: String(row.hostname),
        status: String(row.status),
        lastError: text(row.last_error),
        updatedAt: date(row.updated_at)!,
      })),
      total: num(count?.n),
    };
  }

  async listFeePeriods(filter: { status?: string }, paging: AdminListInput): Promise<{ items: AdminFeePeriod[]; total: number }> {
    const where =
      filter.status === 'overdue'
        ? sql`status = 'invoiced' and period_end < now() - interval '14 days'`
        : filter.status
          ? sql`status = ${filter.status}`
          : sql`true`;
    const rows = await this.rows(sql`
      select id, tenant_id, kind, period_start, period_end, revenue_cents, fee_cents, status, created_at from billing_fee_periods
      where ${where} order by created_at desc, id limit ${paging.limit} offset ${paging.offset}`);
    const [count] = await this.rows(sql`select count(*)::int as n from billing_fee_periods where ${where}`);
    return {
      items: rows.map((row) => ({
        id: String(row.id),
        tenantId: String(row.tenant_id),
        kind: String(row.kind),
        periodStart: date(row.period_start)!,
        periodEnd: date(row.period_end)!,
        revenueCents: num(row.revenue_cents),
        feeCents: num(row.fee_cents),
        status: String(row.status),
        createdAt: date(row.created_at)!,
      })),
      total: num(count?.n),
    };
  }

  async listRefunds(filter: { status: string }, paging: AdminListInput, stuckBefore: Date): Promise<{ items: AdminRefund[]; total: number }> {
    const rows = await this.rows(sql`
      select id, tenant_id, order_id, amount_cents, reason, status, source, charge_ref, gateway_ref, failure_code, created_at, updated_at from refunds
      where status = ${filter.status} order by created_at, id limit ${paging.limit} offset ${paging.offset}`);
    const [count] = await this.rows(sql`select count(*)::int as n from refunds where status = ${filter.status}`);
    return {
      items: rows.map((row) => ({
        id: String(row.id),
        tenantId: String(row.tenant_id),
        orderId: String(row.order_id),
        amountCents: num(row.amount_cents),
        reason: String(row.reason),
        status: String(row.status),
        source: String(row.source),
        chargeRef: text(row.charge_ref),
        gatewayRef: text(row.gateway_ref),
        failureCode: text(row.failure_code),
        createdAt: date(row.created_at)!,
        updatedAt: date(row.updated_at)!,
        resolvable: row.status === 'pending' && date(row.created_at)!.getTime() <= stuckBefore.getTime(),
      })),
      total: num(count?.n),
    };
  }
}
