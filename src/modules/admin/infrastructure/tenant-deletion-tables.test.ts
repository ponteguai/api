import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { is } from 'drizzle-orm';
import { getTableConfig, PgTable } from 'drizzle-orm/pg-core';
import * as schema from '../../../shared/infrastructure/persistence/schema';
import { TENANT_TABLES_IN_DELETE_ORDER } from './drizzle-tenant-deletion.repository';

/**
 * Purged or deleted separately: the audit log (append-only, purge function), plan grants and announcement deliveries (the
 * runtime role cannot delete them: `purge_tenant_platform_rows`), the tenant row itself and the deletion record.
 */
const HANDLED_APART = new Set(['audit_logs', 'plan_grants', 'announcement_deliveries', 'tenants', 'tenant_deletions']);

describe('tenant deletion covers every tenant table', () => {
  const tables = (Object.values(schema) as unknown[]).filter((value): value is PgTable => is(value, PgTable)).map((table) => getTableConfig(table));

  it('deletes every table of schema.ts that has a tenant_id (a new tenant table must be added to the delete order)', () => {
    const tenantTables = tables.filter((table) => table.columns.some((column) => column.name === 'tenant_id')).map((table) => table.name);
    const missing = tenantTables.filter((name) => !HANDLED_APART.has(name) && !(TENANT_TABLES_IN_DELETE_ORDER as readonly string[]).includes(name));
    assert.deepEqual(missing, []);
  });

  it('lists only real tables, each once', () => {
    const names = new Set(tables.map((table) => table.name));
    assert.deepEqual(TENANT_TABLES_IN_DELETE_ORDER.filter((name) => !names.has(name)), []);
    assert.equal(new Set(TENANT_TABLES_IN_DELETE_ORDER).size, TENANT_TABLES_IN_DELETE_ORDER.length);
  });
});
