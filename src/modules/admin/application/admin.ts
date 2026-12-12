import type { TenantTransactionRunner } from '../../../shared/application/tenant-transaction-runner.port';
import { ConflictError, NotFoundError, ValidationError } from '../../../shared/domain/errors';
import type { Page } from '../../../shared/domain/pagination';
import { assertUuid, requireText } from '../../../shared/domain/validation';
import { NO_AUDIT, parseAuditFilter, parsePaging, type AuditLogFilter, type AuditLogReader, type AuditLogger, type StoredAuditLog } from '../../audit/application/audit';
import { AUDIT_ACTIONS } from '../../audit/domain/audit';
import type { PlanCatalog } from '../../billing/application/ports';
import type { PlanSource } from '../../billing/domain/plan-grant';
import type { Plan } from '../../billing/domain/plans';
import { STUCK_REFUND_AFTER_MS } from '../../payments/application/refund-use-cases';

export const TENANT_STATUSES = ['active', 'suspended'] as const;
export type TenantStatus = (typeof TENANT_STATUSES)[number];

export interface AdminOverview {
  generatedAt: Date;
  tenants: { total: number; byStatus: Record<TenantStatus, number>; byPlan: { planKey: string; planName: string; count: number }[] };
  /** Sum of the monthly price of every `active` subscription (trials and past-due ones are not counted). An estimate: the amount charged is Stripe's. */
  mrrCents: number;
  /** What buyers paid (net of refunds) for LIVE orders paid in the last 30 days, all tenants; test orders are excluded. */
  gmv30dCents: number;
  /** Revenue fee invoiced in the last 30 days (fee periods created in the window). */
  feesInvoiced30dCents: number;
  /** Live orders created in the last 24 h / 7 d; `testLast7d` counts the test orders of the last 7 days separately. */
  orders: { last24h: number; last7d: number; testLast7d: number };
  aiJobs: { dead: number; failed: number };
  domains: { pending: number; failed: number };
  /** Fee periods still `invoiced` (unpaid) more than 14 days after the period ended. There is no `failed` status: this is the closest signal. */
  feePeriodsOverdue: number;
}

export interface AdminTenantRow {
  id: string;
  name: string;
  status: TenantStatus;
  /** The effective plan: an active plan grant, else the entitled subscription's plan, else the default plan. */
  planKey: string;
  planName: string;
  planSource: PlanSource;
  /** Expiry of the active plan grant (null when there is none or it never expires). */
  grantExpiresAt: Date | null;
  subscriptionStatus: string;
  stores: number;
  members: number;
  createdAt: Date;
  lastActivityAt: Date | null;
}

export interface AdminTenantDetail {
  tenant: { id: string; name: string; status: TenantStatus; createdAt: Date; suspendedReason: string | null; suspendedAt: Date | null; suspendedBy: string | null };
  members: { userId: string; role: string; email: string | null; name: string | null; joinedAt: Date }[];
  stores: { id: string; name: string; slug: string; status: string; createdAt: Date; paymentsMode: 'test' | 'live' | 'none'; testOrders: number; domains: { hostname: string; status: string }[] }[];
  subscription: { status: string; planKey: string | null; currentPeriodEnd: Date | null; cancelAtPeriodEnd: boolean } | null;
  /** The effective plan (see AdminTenantRow.planKey). */
  plan: { key: string; name: string; source: PlanSource };
  /** The active plan grant, when there is one. */
  planGrant: { id: string; planKey: string; planName: string; reason: string; grantedBy: string; startsAt: Date; expiresAt: Date | null; createdAt: Date } | null;
  usage: {
    stores: { used: number; limit: number | null };
    members: { used: number; limit: number | null };
    channels: { used: number; limit: number | null };
    agents: { used: number; limit: number | null };
    /** This calendar month (Brazil, UTC-3). */
    aiReplies: { used: number; limit: number | null };
    /** This calendar month (Brazil, UTC-3). */
    designRuns: { used: number; limit: number | null };
  };
  /** Live orders only. */
  gmvByMonth: { month: string; gmvCents: number; orders: number }[];
  /** Orders placed while a store was in test mode, all stores. */
  testOrders: number;
  lastActivityAt: Date | null;
  aiJobs: Record<string, number>;
  recentAudit: StoredAuditLog[];
}

export interface AdminAiJob {
  id: string;
  tenantId: string;
  conversationId: string;
  status: string;
  attempts: number;
  maxAttempts: number;
  lastError: string | null;
  updatedAt: Date;
}

export interface AdminDomain {
  id: string;
  tenantId: string;
  storeId: string;
  hostname: string;
  status: string;
  lastError: string | null;
  updatedAt: Date;
}

export interface AdminFeePeriod {
  id: string;
  tenantId: string;
  kind: string;
  periodStart: Date;
  periodEnd: Date;
  revenueCents: number;
  feeCents: number;
  status: string;
  createdAt: Date;
}

export interface AdminRefund {
  id: string;
  tenantId: string;
  orderId: string;
  amountCents: number;
  reason: string;
  status: string;
  source: string;
  chargeRef: string | null;
  gatewayRef: string | null;
  failureCode: string | null;
  createdAt: Date;
  updatedAt: Date;
  /** A `pending` refund older than 15 minutes: the only kind `POST /v1/admin/refunds/:id/resolve` accepts. */
  resolvable: boolean;
}

export interface AdminListInput {
  limit: number;
  offset: number;
}

/** Read side of the platform back-office. Runs in the system scope: aggregate queries, never row dumps of one tenant's data. */
export interface TenantOwnUsage {
  agents: number;
  aiReplies: number;
  designRuns: number;
}

export interface AdminReader {
  overview(plans: readonly Plan[]): Promise<AdminOverview>;
  listTenants(filter: { q?: string; status?: TenantStatus; planKey?: string }, paging: AdminListInput, plans: readonly Plan[]): Promise<{ items: AdminTenantRow[]; total: number }>;
  tenantDetail(tenantId: string, plans: readonly Plan[]): Promise<Omit<AdminTenantDetail, 'recentAudit'> | null>;
  /** Agents, AI replies and design runs this month. The only method called in the TENANT's scope: those tables are tenant-only. */
  tenantOwnUsage(tenantId: string): Promise<TenantOwnUsage>;
  /** `active -> suspended`; false when the tenant was already suspended. */
  suspend(tenantId: string, reason: string, by: string, now: Date): Promise<boolean>;
  unsuspend(tenantId: string): Promise<boolean>;
  tenantStatus(tenantId: string): Promise<TenantStatus | null>;
  listAiJobs(filter: { status: 'dead' | 'failed' }, paging: AdminListInput): Promise<{ items: AdminAiJob[]; total: number }>;
  /** Back to `queued` with a fresh attempt budget. Null when the job is not dead/failed; throws ConflictError when its conversation already has a queued job. */
  retryAiJob(jobId: string, now: Date): Promise<AdminAiJob | null>;
  listDomains(filter: { status?: string }, paging: AdminListInput): Promise<{ items: AdminDomain[]; total: number }>;
  listFeePeriods(filter: { status?: string }, paging: AdminListInput): Promise<{ items: AdminFeePeriod[]; total: number }>;
  /** Oldest first, so the longest-stuck ones lead; refunds created before `stuckBefore` that are still pending are `resolvable`. */
  listRefunds(filter: { status: string }, paging: AdminListInput, stuckBefore: Date): Promise<{ items: AdminRefund[]; total: number }>;
}

export const ADMIN_READER = Symbol('AdminReader');

const AI_JOB_FILTERS = ['dead', 'failed'] as const;
const DOMAIN_STATUSES = ['pending', 'active', 'failed'] as const;
const FEE_STATUSES = ['invoiced', 'paid', 'waived', 'overdue'] as const;
const REFUND_FILTERS = ['pending', 'succeeded', 'failed'] as const;

function oneOf<T extends string>(value: unknown, allowed: readonly T[], name: string): T | undefined {
  if (value === undefined || value === '') return undefined;
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) throw new ValidationError(`${name} must be one of: ${allowed.join(', ')}`);
  return value as T;
}

export class GetAdminOverview {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly reader: AdminReader,
    private readonly catalog: PlanCatalog,
  ) {}

  execute(): Promise<AdminOverview> {
    return this.runner.runAsSystem(async () => this.reader.overview(await this.catalog.list()));
  }
}

export class ListAdminTenants {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly reader: AdminReader,
    private readonly catalog: PlanCatalog,
  ) {}

  async execute(input: Record<string, unknown>): Promise<Page<AdminTenantRow>> {
    const status = oneOf(input.status, TENANT_STATUSES, 'status');
    const q = typeof input.q === 'string' && input.q.trim() ? input.q.trim().slice(0, 100) : undefined;
    const paging = parsePaging(input);
    return this.runner.runAsSystem(async () => {
      const plans = await this.catalog.list();
      const planKey = oneOf(input.plan, plans.map((plan) => plan.key), 'plan');
      return this.reader.listTenants({ q, status, planKey }, paging, plans);
    });
  }
}

/** One tenant's profile for support. Reading it is itself audited (`admin.tenant.viewed`), in the tenant's own trail too. */
export class GetAdminTenant {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly reader: AdminReader,
    private readonly logs: AuditLogReader,
    private readonly audit: AuditLogger,
    private readonly catalog: PlanCatalog,
  ) {}

  async execute(tenantId: string): Promise<AdminTenantDetail> {
    assertUuid(tenantId, 'tenantId');
    const result = await this.runner.runAsSystem(async () => {
      const detail = await this.reader.tenantDetail(tenantId, await this.catalog.list());
      if (!detail) throw new NotFoundError('Tenant', tenantId);
      await this.audit.record({
        tenantId,
        action: AUDIT_ACTIONS.adminTenantViewed,
        entityType: 'tenant',
        entityId: tenantId,
        summary: 'Platform admin viewed the tenant profile',
      });
      const recentAudit = await this.logs.list({ tenantId }, { limit: 20, offset: 0 });
      return { ...detail, recentAudit };
    });
    // Counts only: read in the tenant's own scope, where its agents, messages and design runs are visible
    const own = await this.runner.run(tenantId, () => this.reader.tenantOwnUsage(tenantId));
    const { usage } = result;
    return {
      ...result,
      usage: {
        ...usage,
        agents: { ...usage.agents, used: own.agents },
        aiReplies: { ...usage.aiReplies, used: own.aiReplies },
        designRuns: { ...usage.designRuns, used: own.designRuns },
      },
    };
  }
}

export class SuspendTenant {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly reader: AdminReader,
    private readonly audit: AuditLogger = NO_AUDIT,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** `by` is the admin's Clerk user id. The reason is required: it is kept in the audit log for the other admins. */
  async execute(tenantId: string, by: string, input: { reason?: unknown }): Promise<{ id: string; status: TenantStatus }> {
    assertUuid(tenantId, 'tenantId');
    const reason = requireText(input.reason, 'reason', 3, 500);
    return this.runner.runAsSystem(async () => {
      if (!(await this.reader.tenantStatus(tenantId))) throw new NotFoundError('Tenant', tenantId);
      if (!(await this.reader.suspend(tenantId, reason, by, this.now()))) throw new ConflictError('the tenant is already suspended');
      await this.audit.record({
        tenantId,
        action: AUDIT_ACTIONS.tenantSuspended,
        entityType: 'tenant',
        entityId: tenantId,
        summary: 'Tenant suspended by a platform admin',
        changes: { status: { before: 'active', after: 'suspended' }, reason: { after: reason } },
      });
      return { id: tenantId, status: 'suspended' };
    });
  }
}

export class UnsuspendTenant {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly reader: AdminReader,
    private readonly audit: AuditLogger = NO_AUDIT,
    private readonly deletions: { find(tenantId: string): Promise<{ status: string } | null> } | null = null,
  ) {}

  async execute(tenantId: string, input: { reason?: unknown }): Promise<{ id: string; status: TenantStatus }> {
    assertUuid(tenantId, 'tenantId');
    const reason = requireText(input.reason, 'reason', 3, 500);
    return this.runner.runAsSystem(async () => {
      if (!(await this.reader.tenantStatus(tenantId))) throw new NotFoundError('Tenant', tenantId);
      // A deletion may already have cancelled the subscription and removed files and domains: there is no way back
      if (await this.deletions?.find(tenantId)) throw new ConflictError('the tenant is being deleted and can no longer be reinstated');
      if (!(await this.reader.unsuspend(tenantId))) throw new ConflictError('the tenant is not suspended');
      await this.audit.record({
        tenantId,
        action: AUDIT_ACTIONS.tenantUnsuspended,
        entityType: 'tenant',
        entityId: tenantId,
        summary: 'Tenant reinstated by a platform admin',
        changes: { status: { before: 'suspended', after: 'active' }, reason: { after: reason } },
      });
      return { id: tenantId, status: 'active' };
    });
  }
}

export class ListAdminAuditLogs {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly reader: AuditLogReader,
  ) {}

  async execute(input: Record<string, unknown>): Promise<Page<StoredAuditLog>> {
    const filter: AuditLogFilter = parseAuditFilter(input);
    if (typeof input.tenantId === 'string' && input.tenantId) {
      assertUuid(input.tenantId, 'tenantId');
      filter.tenantId = input.tenantId;
    }
    const paging = parsePaging(input);
    return this.runner.runAsSystem(async () => ({ items: await this.reader.list(filter, paging), total: await this.reader.count(filter) }));
  }
}

export class ListAdminAiJobs {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly reader: AdminReader,
  ) {}

  async execute(input: Record<string, unknown>): Promise<Page<AdminAiJob>> {
    const status = oneOf(input.status, AI_JOB_FILTERS, 'status') ?? 'dead';
    return this.runner.runAsSystem(() => this.reader.listAiJobs({ status }, parsePaging(input)));
  }
}

export class RetryAdminAiJob {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly reader: AdminReader,
    private readonly audit: AuditLogger = NO_AUDIT,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async execute(jobId: string): Promise<AdminAiJob> {
    assertUuid(jobId, 'jobId');
    return this.runner.runAsSystem(async () => {
      const job = await this.reader.retryAiJob(jobId, this.now());
      if (!job) throw new NotFoundError('Dead or failed AI job', jobId);
      await this.audit.record({
        tenantId: job.tenantId,
        action: AUDIT_ACTIONS.adminAiJobRetried,
        entityType: 'ai_job',
        entityId: job.id,
        summary: 'Platform admin re-queued an AI job',
        changes: { status: job.status, attempts: job.attempts },
      });
      return job;
    });
  }
}

export class ListAdminDomains {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly reader: AdminReader,
  ) {}

  async execute(input: Record<string, unknown>): Promise<Page<AdminDomain>> {
    const status = oneOf(input.status, DOMAIN_STATUSES, 'status');
    return this.runner.runAsSystem(() => this.reader.listDomains({ status }, parsePaging(input)));
  }
}

export class ListAdminFeePeriods {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly reader: AdminReader,
  ) {}

  async execute(input: Record<string, unknown>): Promise<Page<AdminFeePeriod>> {
    const status = oneOf(input.status, FEE_STATUSES, 'status');
    return this.runner.runAsSystem(() => this.reader.listFeePeriods({ status }, parsePaging(input)));
  }
}

/** Refunds across tenants (default `pending`, oldest first): the queue of the ones the gateway never confirmed. */
export class ListAdminRefunds {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly reader: AdminReader,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async execute(input: Record<string, unknown>): Promise<Page<AdminRefund>> {
    const status = oneOf(input.status, REFUND_FILTERS, 'status') ?? 'pending';
    const paging = parsePaging(input);
    const stuckBefore = new Date(this.now().getTime() - STUCK_REFUND_AFTER_MS);
    return this.runner.runAsSystem(() => this.reader.listRefunds({ status }, paging, stuckBefore));
  }
}
