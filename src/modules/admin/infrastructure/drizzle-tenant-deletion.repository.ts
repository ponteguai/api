import { Inject, Injectable } from '@nestjs/common';
import { sql, type SQL } from 'drizzle-orm';
import { TenantDatabase } from '../../../shared/infrastructure/persistence/tenant-database';
import type { TenantStatus } from '../application/admin';
import { DELETION_STEPS, type DeletionReport, type DeletionStatus, type DeletionStep, type TenantDeletion, type TenantDeletionRepository } from '../application/tenant-deletion';

/**
 * Every table that holds a tenant's rows, children before parents (the foreign keys mostly do not cascade). `audit_logs` is
 * purged through `purge_tenant_audit_logs` and `tenants` goes last. A test compares this list with every table of `schema.ts`
 * that has a `tenant_id`: a new tenant table cannot ship without being deleted with its tenant.
 */
export const TENANT_TABLES_IN_DELETE_ORDER = [
  'order_requests',
  'ai_jobs',
  'messages',
  'conversations',
  'channels',
  'agents',
  'notification_ledger',
  'order_reviews',
  'shipment_events',
  'shipment_items',
  'shipments',
  'refunds',
  'payments',
  'checkout_requests',
  'order_items',
  'orders',
  'customers',
  'store_products',
  'products',
  'store_domains',
  'store_slugs',
  'payment_credentials',
  'webhook_events',
  'stores',
  'invitations',
  'memberships',
  'billing_fee_periods',
  'subscriptions',
] as const;

type Row = Record<string, unknown>;

const toDate = (value: unknown): Date | null => (value instanceof Date ? value : typeof value === 'string' || typeof value === 'number' ? new Date(value) : null);
const toText = (value: unknown): string | null => (typeof value === 'string' ? value : null);

function toDeletion(row: Row): TenantDeletion {
  const steps = Array.isArray(row.completed_steps) ? (row.completed_steps as string[]) : [];
  return {
    tenantId: String(row.tenant_id),
    tenantName: String(row.tenant_name),
    requestedBy: String(row.requested_by),
    status: String(row.status) as DeletionStatus,
    completedSteps: DELETION_STEPS.filter((step) => steps.includes(step)),
    report: (row.report && typeof row.report === 'object' ? row.report : {}) as DeletionReport,
    lastError: toText(row.last_error),
    attempts: Number(row.attempts),
    requestedAt: toDate(row.requested_at)!,
    updatedAt: toDate(row.updated_at)!,
    completedAt: toDate(row.completed_at),
  };
}

const COLUMNS = sql.raw('tenant_id, tenant_name, requested_by, status, completed_steps, report, last_error, attempts, requested_at, updated_at, completed_at');

/** Progress rows in the system scope; the tenant's own rows in its scope (the forced RLS policies of every table apply). */
@Injectable()
export class DrizzleTenantDeletionRepository implements TenantDeletionRepository {
  constructor(@Inject(TenantDatabase) private readonly db: TenantDatabase) {}

  private async rows(query: SQL): Promise<Row[]> {
    return (await this.db.tx.execute(query)).rows;
  }

  private async count(query: SQL): Promise<number> {
    return (await this.db.tx.execute(query)).rowCount ?? 0;
  }

  async find(tenantId: string): Promise<TenantDeletion | null> {
    const [row] = await this.rows(sql`select ${COLUMNS} from tenant_deletions where tenant_id = ${tenantId}::uuid`);
    return row ? toDeletion(row) : null;
  }

  async findForUpdate(tenantId: string): Promise<TenantDeletion | null> {
    const [row] = await this.rows(sql`select ${COLUMNS} from tenant_deletions where tenant_id = ${tenantId}::uuid for update`);
    return row ? toDeletion(row) : null;
  }

  async tenant(tenantId: string): Promise<{ name: string; status: TenantStatus } | null> {
    const [row] = await this.rows(sql`select name, status from tenants where id = ${tenantId}::uuid`);
    return row ? { name: String(row.name), status: row.status === 'suspended' ? 'suspended' : 'active' } : null;
  }

  async insert(deletion: TenantDeletion): Promise<void> {
    await this.db.tx.execute(sql`
      insert into tenant_deletions (tenant_id, tenant_name, requested_by, status, completed_steps, report, last_error, attempts, requested_at, updated_at, completed_at)
      values (${deletion.tenantId}::uuid, ${deletion.tenantName}, ${deletion.requestedBy}, ${deletion.status}, ${`{${deletion.completedSteps.join(',')}}`}::text[],
              ${JSON.stringify(deletion.report)}::jsonb, ${deletion.lastError}, ${deletion.attempts}, ${deletion.requestedAt}::timestamptz,
              ${deletion.updatedAt}::timestamptz, ${deletion.completedAt}::timestamptz)`);
  }

  async resume(tenantId: string, now: Date): Promise<TenantDeletion> {
    const [row] = await this.rows(sql`
      update tenant_deletions set status = 'running', attempts = attempts + 1, last_error = null, updated_at = ${now}::timestamptz
      where tenant_id = ${tenantId}::uuid and status <> 'completed' returning ${COLUMNS}`);
    if (!row) throw new Error('tenant deletion not found');
    return toDeletion(row);
  }

  async stepDone(tenantId: string, step: DeletionStep, report: DeletionReport, now: Date): Promise<void> {
    await this.db.tx.execute(sql`
      update tenant_deletions
      set completed_steps = case when ${step} = any(completed_steps) then completed_steps else array_append(completed_steps, ${step}::text) end,
          report = report || ${JSON.stringify(report)}::jsonb,
          updated_at = ${now}::timestamptz
      where tenant_id = ${tenantId}::uuid and status = 'running'`);
  }

  async failed(tenantId: string, error: string, now: Date): Promise<void> {
    await this.db.tx.execute(sql`
      update tenant_deletions set status = 'failed', last_error = ${error.slice(0, 500)}, updated_at = ${now}::timestamptz
      where tenant_id = ${tenantId}::uuid and status = 'running'`);
  }

  async completed(tenantId: string, now: Date): Promise<void> {
    await this.db.tx.execute(sql`
      update tenant_deletions set status = 'completed', last_error = null, updated_at = ${now}::timestamptz, completed_at = ${now}::timestamptz
      where tenant_id = ${tenantId}::uuid and status = 'running'`);
  }

  async channelInstances(): Promise<string[]> {
    return (await this.rows(sql`select instance_name from channels order by created_at`)).map((row) => String(row.instance_name));
  }

  async customDomains(): Promise<{ hostname: string; providerId: string | null }[]> {
    return (await this.rows(sql`select hostname, provider_id from store_domains order by hostname`)).map((row) => ({
      hostname: String(row.hostname),
      providerId: toText(row.provider_id),
    }));
  }

  async eraseSecrets(): Promise<number> {
    const credentials = await this.count(sql`delete from payment_credentials where tenant_id = app_current_tenant()`);
    const tokens = await this.count(sql`update channels set instance_token_ciphertext = null where tenant_id = app_current_tenant() and instance_token_ciphertext is not null`);
    return credentials + tokens;
  }

  async eraseData(tenantId: string): Promise<{ rows: number; auditEntries: number }> {
    let rows = 0;
    for (const table of TENANT_TABLES_IN_DELETE_ORDER) rows += await this.count(sql`delete from ${sql.identifier(table)} where tenant_id = ${tenantId}::uuid`);
    // Plan grants and announcement deliveries cannot be deleted by the runtime role: a guarded function does it (0005)
    const [platformRows] = await this.rows(sql`select purge_tenant_platform_rows(${tenantId}::uuid)::int as n`);
    rows += Number(platformRows?.n ?? 0);
    const [purged] = await this.rows(sql`select purge_tenant_audit_logs(${tenantId}::uuid)::int as n`);
    rows += await this.count(sql`delete from tenants where id = ${tenantId}::uuid`);
    return { rows, auditEntries: Number(purged?.n ?? 0) };
  }
}
