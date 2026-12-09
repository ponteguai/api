import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, count, desc, eq, gte, lte, sql, type SQL } from 'drizzle-orm';
import { TENANT_TRANSACTION_RUNNER, type TenantTransactionRunner } from '../../../shared/application/tenant-transaction-runner.port';
import { requestContext } from '../../../shared/infrastructure/observability/request-context';
import * as schema from '../../../shared/infrastructure/persistence/schema';
import { TenantDatabase } from '../../../shared/infrastructure/persistence/tenant-database';
import type { AuditLogFilter, AuditLogReader, AuditLogger, StoredAuditLog } from '../application/audit';
import { toAuditRecord, type ActorType, type AuditActor, type AuditEntry } from '../domain/audit';

const SYSTEM_ACTOR: AuditActor = { type: 'system', id: null, label: null };

/** Who is acting, from the request context; outside a request (jobs) it is the system. */
export function currentAuditContext() {
  const context = requestContext.getStore();
  return {
    actor: context?.actor ?? SYSTEM_ACTOR,
    requestId: context?.requestId ?? null,
    ip: context?.ip ?? null,
    userAgent: context?.userAgent ?? null,
    tool: context?.tool ?? null,
  };
}

@Injectable()
export class DrizzleAuditLogger implements AuditLogger {
  private readonly logger = new Logger('Audit');

  constructor(
    @Inject(TenantDatabase) private readonly db: TenantDatabase,
    @Inject(TENANT_TRANSACTION_RUNNER) private readonly runner: TenantTransactionRunner,
  ) {}

  async record(entry: AuditEntry): Promise<void> {
    await this.db.tx.insert(schema.auditLogs).values(toAuditRecord(entry, currentAuditContext(), new Date()));
  }

  async recordDetached(entry: AuditEntry): Promise<void> {
    try {
      const write = () => this.record(entry);
      if (entry.tenantId) await this.runner.run(entry.tenantId, write);
      else await this.runner.runAsSystem(write);
    } catch (error) {
      // The trail is best effort for events that have no transaction of their own to join
      this.logger.error(`could not write audit entry ${entry.action}: ${error instanceof Error ? error.message : 'unknown error'}`);
    }
  }
}

const escapeLike = (text: string) => text.replace(/[\\%_]/g, (char) => `\\${char}`);

function conditions(filter: AuditLogFilter): SQL | undefined {
  const { auditLogs } = schema;
  const parts: SQL[] = [];
  if (filter.tenantId) parts.push(eq(auditLogs.tenantId, filter.tenantId));
  if (filter.actorId) parts.push(eq(auditLogs.actorId, filter.actorId));
  if (filter.actorType) parts.push(eq(auditLogs.actorType, filter.actorType));
  if (filter.actionPrefix) parts.push(sql`${auditLogs.action} like ${`${escapeLike(filter.actionPrefix)}%`} escape '\\'`);
  if (filter.entityType) parts.push(eq(auditLogs.entityType, filter.entityType));
  if (filter.entityId) parts.push(eq(auditLogs.entityId, filter.entityId));
  if (filter.storeId) parts.push(eq(auditLogs.storeId, filter.storeId));
  if (filter.from) parts.push(gte(auditLogs.occurredAt, filter.from));
  if (filter.to) parts.push(lte(auditLogs.occurredAt, filter.to));
  return parts.length > 0 ? and(...parts) : undefined;
}

@Injectable()
export class DrizzleAuditLogReader implements AuditLogReader {
  constructor(@Inject(TenantDatabase) private readonly db: TenantDatabase) {}

  async list(filter: AuditLogFilter, paging: { limit: number; offset: number }): Promise<StoredAuditLog[]> {
    const rows = await this.db.tx
      .select()
      .from(schema.auditLogs)
      .where(conditions(filter))
      .orderBy(desc(schema.auditLogs.occurredAt), desc(schema.auditLogs.id))
      .limit(paging.limit)
      .offset(paging.offset);
    return rows.map((row) => ({ ...row, actorType: row.actorType as ActorType }));
  }

  async count(filter: AuditLogFilter): Promise<number> {
    const [row] = await this.db.tx.select({ total: count() }).from(schema.auditLogs).where(conditions(filter));
    return Number(row?.total ?? 0);
  }
}
