import { randomUUID } from 'node:crypto';
import type { TenantTransactionRunner } from '../../../shared/application/tenant-transaction-runner.port';
import { ConflictError, NotFoundError, ValidationError } from '../../../shared/domain/errors';
import { assertUuid, requireText } from '../../../shared/domain/validation';
import { NO_AUDIT, type AuditLogger } from '../../audit/application/audit';
import { AUDIT_ACTIONS } from '../../audit/domain/audit';
import type { PlanCatalog, PlanGrantRepository } from '../../billing/application/ports';
import { isGrantActive, planGrantStatus, type PlanGrant, type PlanGrantStatus } from '../../billing/domain/plan-grant';
import type { Plan } from '../../billing/domain/plans';
import type { AdminReader } from './admin';

interface Clock {
  newId: () => string;
  now: () => Date;
}

const defaultClock: Clock = { newId: randomUUID, now: () => new Date() };

/** How many past grants `GET /v1/admin/tenants/:id/plan-grant` returns. */
export const PLAN_GRANT_HISTORY_LIMIT = 50;

export interface PlanGrantView {
  id: string;
  planKey: string;
  /** The plan's current name (the key when the plan is unknown). */
  planName: string;
  reason: string;
  grantedBy: string;
  startsAt: Date;
  expiresAt: Date | null;
  revokedAt: Date | null;
  revokedBy: string | null;
  createdAt: Date;
  status: PlanGrantStatus;
}

export interface TenantPlanGrants {
  /** The grant deciding the tenant's plan right now, or null. */
  active: PlanGrantView | null;
  /** Every grant, newest first (the active one included). */
  history: PlanGrantView[];
}

export function toPlanGrantView(grant: PlanGrant, plans: readonly Plan[], now: Date): PlanGrantView {
  return {
    id: grant.id,
    planKey: grant.planKey,
    planName: plans.find((plan) => plan.key === grant.planKey)?.name ?? grant.planKey,
    reason: grant.reason,
    grantedBy: grant.grantedBy,
    startsAt: grant.startsAt,
    expiresAt: grant.expiresAt,
    revokedAt: grant.revokedAt,
    revokedBy: grant.revokedBy,
    createdAt: grant.createdAt,
    status: planGrantStatus(grant, now),
  };
}

const ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;
/** A grant runs for at most this long; renew it after that. */
const MAX_GRANT_MS = 5 * 366 * 24 * 60 * 60_000;

/** null = no expiry. Must be an ISO date-time with a time zone, in the future and within 5 years. */
export function parseExpiresAt(value: unknown, now: Date): Date | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !ISO_DATE_TIME.test(value)) throw new ValidationError('expiresAt must be an ISO date-time with a time zone (e.g. 2027-01-31T23:59:59-03:00)');
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new ValidationError('expiresAt is not a valid date');
  if (date.getTime() <= now.getTime()) throw new ValidationError('expiresAt must be in the future');
  if (date.getTime() - now.getTime() > MAX_GRANT_MS) throw new ValidationError('expiresAt must be within 5 years');
  return date;
}

const assertTenant = async (reader: AdminReader, tenantId: string) => {
  if (!(await reader.tenantStatus(tenantId))) throw new NotFoundError('Tenant', tenantId);
};

export class GetTenantPlanGrants {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly reader: AdminReader,
    private readonly grants: PlanGrantRepository,
    private readonly catalog: PlanCatalog,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async execute(tenantId: string): Promise<TenantPlanGrants> {
    assertUuid(tenantId, 'tenantId');
    return this.runner.runAsSystem(async () => {
      await assertTenant(this.reader, tenantId);
      const now = this.now();
      const plans = await this.catalog.list();
      const history = (await this.grants.list(tenantId, PLAN_GRANT_HISTORY_LIMIT)).map((grant) => toPlanGrantView(grant, plans, now));
      return { active: history.find((grant) => grant.status === 'active') ?? null, history };
    });
  }
}

/**
 * Gives a tenant a plan without Stripe (courtesy, partnership, test companies), optionally until `expiresAt`. It replaces
 * the open grant, if any. Only active, non-default plans can be granted; the tenant's Stripe subscription is not touched.
 */
export class GrantPlan {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly reader: AdminReader,
    private readonly grants: PlanGrantRepository,
    private readonly catalog: PlanCatalog,
    private readonly audit: AuditLogger = NO_AUDIT,
    private readonly clock: Clock = defaultClock,
  ) {}

  /** `by` is the admin's Clerk user id. */
  async execute(tenantId: string, by: string, input: { planKey?: unknown; reason?: unknown; expiresAt?: unknown }): Promise<PlanGrantView> {
    assertUuid(tenantId, 'tenantId');
    if (typeof input.planKey !== 'string' || !input.planKey) throw new ValidationError('planKey is required');
    const planKey = input.planKey;
    const reason = requireText(input.reason, 'reason', 3, 500);
    const now = this.clock.now();
    const expiresAt = parseExpiresAt(input.expiresAt, now);

    return this.runner.runAsSystem(async () => {
      await assertTenant(this.reader, tenantId);
      const plans = await this.catalog.list();
      const plan = plans.find((candidate) => candidate.key === planKey);
      if (!plan) throw new ValidationError('unknown plan');
      if (plan.isDefault) throw new ValidationError('the default plan cannot be granted: revoke the grant instead');
      if (plan.status !== 'active') throw new ValidationError('archived plans cannot be granted');

      const open = await this.grants.findOpen(tenantId);
      const previous = open && isGrantActive(open, now) ? open : null;
      if (open && !(await this.grants.close(open.id, now, by))) throw new ConflictError('the plan grant changed meanwhile: try again');

      const grant: PlanGrant = {
        id: this.clock.newId(),
        tenantId,
        planKey,
        reason,
        grantedBy: by,
        startsAt: now,
        expiresAt,
        revokedAt: null,
        revokedBy: null,
        createdAt: now,
      };
      await this.grants.insert(grant);
      await this.audit.record({
        tenantId,
        action: AUDIT_ACTIONS.adminBillingPlanGranted,
        entityType: 'plan_grant',
        entityId: grant.id,
        summary: `Plan ${plan.key} granted by a platform admin ${expiresAt ? `until ${expiresAt.toISOString()}` : 'with no expiry'}`,
        changes: {
          planKey: { before: previous?.planKey ?? null, after: plan.key },
          reason: { after: reason },
          expiresAt: { before: previous ? (previous.expiresAt?.toISOString() ?? null) : null, after: expiresAt?.toISOString() ?? null },
        },
      });
      return toPlanGrantView(grant, plans, now);
    });
  }
}

/** Ends the active grant now: the tenant goes back to its subscription's plan or the default plan. */
export class RevokePlanGrant {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly reader: AdminReader,
    private readonly grants: PlanGrantRepository,
    private readonly catalog: PlanCatalog,
    private readonly audit: AuditLogger = NO_AUDIT,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async execute(tenantId: string, by: string): Promise<PlanGrantView> {
    assertUuid(tenantId, 'tenantId');
    return this.runner.runAsSystem(async () => {
      await assertTenant(this.reader, tenantId);
      const now = this.now();
      const open = await this.grants.findOpen(tenantId);
      if (!open || !isGrantActive(open, now)) throw new ConflictError('the tenant has no active plan grant');
      if (!(await this.grants.close(open.id, now, by))) throw new ConflictError('the plan grant changed meanwhile: try again');
      await this.audit.record({
        tenantId,
        action: AUDIT_ACTIONS.adminBillingPlanGrantRevoked,
        entityType: 'plan_grant',
        entityId: open.id,
        summary: `Plan grant of ${open.planKey} revoked by a platform admin`,
        changes: { planKey: { before: open.planKey }, status: { before: 'active', after: 'revoked' } },
      });
      return toPlanGrantView({ ...open, revokedAt: now, revokedBy: by }, await this.catalog.list(), now);
    });
  }
}
