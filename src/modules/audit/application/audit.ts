import type { TenantTransactionRunner } from '../../../shared/application/tenant-transaction-runner.port';
import { ValidationError } from '../../../shared/domain/errors';
import type { Page } from '../../../shared/domain/pagination';
import { AUDIT_ACTIONS, ACTOR_TYPES, type ActorType, type AuditEntry, type AuditRecord } from '../domain/audit';

/** Writes the audit trail. */
export interface AuditLogger {
  /**
   * Writes in the caller's transaction (it must run inside a `TenantTransactionRunner` scope): the entry exists if and
   * only if the audited change committed, and a failure to write it aborts the change.
   */
  record(entry: AuditEntry): Promise<void>;
  /**
   * For events that happen after the commit or outside any request (a gateway call, a job): opens its own transaction
   * (system scope when the entry has no tenant). Never throws: failures are logged.
   */
  recordDetached(entry: AuditEntry): Promise<void>;
}

export const AUDIT_LOGGER = Symbol('AuditLogger');

export const NO_AUDIT: AuditLogger = { record: () => Promise.resolve(), recordDetached: () => Promise.resolve() };

export interface StoredAuditLog extends AuditRecord {
  id: string;
}

export interface AuditLogFilter {
  actorId?: string;
  actorType?: ActorType;
  /** `order.` matches `order.refund.requested`; a full action matches itself. */
  actionPrefix?: string;
  entityType?: string;
  entityId?: string;
  storeId?: string;
  from?: Date;
  to?: Date;
  tenantId?: string;
}

export interface AuditLogReader {
  /** Newest first. The tenant filter is applied by the row-level policy in the tenant scope, explicitly in the system scope. */
  list(filter: AuditLogFilter, paging: { limit: number; offset: number }): Promise<StoredAuditLog[]>;
  count(filter: AuditLogFilter): Promise<number>;
}

export const AUDIT_LOG_READER = Symbol('AuditLogReader');

export const EXPORT_ROW_CAP = 10_000;

const ACTION_PREFIX_RE = /^[a-z][a-z0-9_.]{0,79}$/;
const ENTITY_RE = /^[a-z][a-z0-9_]{0,39}$/;
const ID_RE = /^[A-Za-z0-9._:-]{1,100}$/;

function parseDate(value: unknown, name: string): Date | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) throw new ValidationError(`${name} must be an ISO 8601 date or date-time`);
  return new Date(value);
}

/** Validates the query string of the audit endpoints (shared by the tenant and the platform-admin lists). */
export function parseAuditFilter(input: Record<string, unknown>): AuditLogFilter {
  const filter: AuditLogFilter = {};
  const text = (name: string, pattern: RegExp): string | undefined => {
    const value = input[name];
    if (value === undefined || value === '') return undefined;
    if (typeof value !== 'string' || !pattern.test(value)) throw new ValidationError(`${name} is not valid`);
    return value;
  };
  const actorId = text('actor', ID_RE);
  if (actorId) filter.actorId = actorId;
  const actorType = input.actorType;
  if (actorType !== undefined && actorType !== '') {
    if (typeof actorType !== 'string' || !(ACTOR_TYPES as readonly string[]).includes(actorType)) throw new ValidationError(`actorType must be one of: ${ACTOR_TYPES.join(', ')}`);
    filter.actorType = actorType as ActorType;
  }
  const action = text('action', ACTION_PREFIX_RE);
  if (action) filter.actionPrefix = action;
  const entityType = text('entityType', ENTITY_RE);
  if (entityType) filter.entityType = entityType;
  const entityId = text('entityId', ID_RE);
  if (entityId) filter.entityId = entityId;
  const storeId = text('storeId', /^[0-9a-f-]{36}$/i);
  if (storeId) filter.storeId = storeId;
  const from = parseDate(input.from, 'from');
  const to = parseDate(input.to, 'to');
  if (from) filter.from = from;
  if (to) filter.to = to;
  if (from && to && from > to) throw new ValidationError('from must not be after to');
  return filter;
}

/** `limit` (1-200, default 50) and `offset` (>= 0) of a list request. */
export function parsePaging(input: Record<string, unknown>): { limit: number; offset: number } {
  const number = (value: unknown, fallback: number): number => {
    if (value === undefined || value === '') return fallback;
    const parsed = Number(value);
    if (!Number.isInteger(parsed)) throw new ValidationError('limit and offset must be integers');
    return parsed;
  };
  return { limit: Math.min(Math.max(number(input.limit, 50), 1), 200), offset: Math.max(number(input.offset, 0), 0) };
}

export class ListAuditLogs {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly reader: AuditLogReader,
  ) {}

  async execute(tenantId: string, input: Record<string, unknown>): Promise<Page<StoredAuditLog>> {
    const filter = parseAuditFilter(input);
    const paging = parsePaging(input);
    return this.runner.run(tenantId, async () => ({ items: await this.reader.list(filter, paging), total: await this.reader.count(filter) }));
  }
}

export interface AuditExport {
  rows: StoredAuditLog[];
  /** More rows matched than the export cap; narrow the filters (or the period) and export again. */
  truncated: boolean;
}

/** Exports the matching rows (capped) and audits the export itself, in the same transaction as the read. */
export class ExportAuditLogs {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly reader: AuditLogReader,
    private readonly audit: AuditLogger,
    private readonly cap: number = EXPORT_ROW_CAP,
  ) {}

  async execute(tenantId: string, input: Record<string, unknown>): Promise<AuditExport> {
    const filter = parseAuditFilter(input);
    return this.runner.run(tenantId, async () => {
      const found = await this.reader.list(filter, { limit: this.cap + 1, offset: 0 });
      const truncated = found.length > this.cap;
      const rows = found.slice(0, this.cap);
      await this.audit.record({
        tenantId,
        action: AUDIT_ACTIONS.auditExported,
        entityType: 'audit_export',
        summary: `Audit log exported (${rows.length} rows${truncated ? ', truncated' : ''})`,
        changes: { rows: rows.length, truncated, filters: Object.keys(filter).join(',') },
      });
      return { rows, truncated };
    });
  }
}
