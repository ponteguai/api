import { Inject, Injectable } from '@nestjs/common';
import { sql, type SQL } from 'drizzle-orm';
import { TenantDatabase } from '../../../shared/infrastructure/persistence/tenant-database';
import type { AdminSearchField, AdminSearchHit, AdminSearchKind, AdminSearchQuery, AdminSearchReader } from '../application/admin-search';

type Row = Record<string, unknown>;

const str = (value: unknown): string => (typeof value === 'string' ? value : typeof value === 'number' ? String(value) : '');
const nullableText = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);

/** Exact (case-insensitive) first, then prefix, then the shortest value. */
const rankBy = (column: SQL, value: string): SQL =>
  sql`(lower(${column}) = ${value}) desc, (left(lower(${column}), ${value.length}) = ${value}) desc, length(${column}), ${column}`;

const TENANT_COLUMNS = sql`tn.id as tenant_id, tn.name as tenant_name, tn.status as tenant_status`;
const STORE_COLUMNS = sql`st.id as store_id, st.name as store_name, st.slug as store_slug`;

function hit(kind: AdminSearchKind, field: AdminSearchField, row: Row, fields: { key: string; label: string; value: string; detail?: string | null }): AdminSearchHit {
  return {
    kind,
    key: fields.key,
    label: fields.label,
    detail: fields.detail ?? null,
    field,
    value: fields.value,
    tenant: { id: str(row.tenant_id), name: str(row.tenant_name), status: row.tenant_status === 'suspended' ? 'suspended' : 'active' },
    store: row.store_id ? { id: str(row.store_id), name: str(row.store_name), slug: str(row.store_slug) } : null,
  };
}

/** Cross-tenant lookups for support, in the system scope. ILIKE scans with a hard limit per kind: the tables are small per platform. */
@Injectable()
export class DrizzleAdminSearchReader implements AdminSearchReader {
  constructor(@Inject(TenantDatabase) private readonly db: TenantDatabase) {}

  private async rows(query: SQL): Promise<Row[]> {
    return (await this.db.tx.execute(query)).rows;
  }

  async search(query: AdminSearchQuery, limit: number): Promise<AdminSearchHit[]> {
    const { term, host, like, hostLike, id } = query;
    const hits: AdminSearchHit[] = [];
    // One after the other: a transaction owns a single connection
    const run = async (statement: SQL, map: (row: Row) => AdminSearchHit) => {
      for (const row of await this.rows(statement)) hits.push(map(row));
    };

    if (id) {
      await run(sql`select ${TENANT_COLUMNS} from tenants tn where tn.id = ${id}::uuid`, (row) =>
        hit('tenant', 'tenant_id', row, { key: str(row.tenant_id), label: str(row.tenant_name), value: str(row.tenant_id) }),
      );
      await run(sql`select ${TENANT_COLUMNS}, ${STORE_COLUMNS} from stores st join tenants tn on tn.id = st.tenant_id where st.id = ${id}::uuid`, (row) =>
        hit('store', 'store_id', row, { key: str(row.store_id), label: str(row.store_name), value: str(row.store_id) }),
      );
      await run(
        sql`select ${TENANT_COLUMNS}, ${STORE_COLUMNS}, o.id as order_id, o.status as order_status
            from orders o join stores st on st.id = o.store_id join tenants tn on tn.id = o.tenant_id where o.id = ${id}::uuid`,
        (row) => hit('order', 'order_id', row, { key: str(row.order_id), label: str(row.order_id), value: str(row.order_id), detail: str(row.order_status) }),
      );
    }

    await run(sql`select ${TENANT_COLUMNS} from tenants tn where tn.name ilike ${like} escape '\\' order by ${rankBy(sql`tn.name`, term)} limit ${limit}`, (row) =>
      hit('tenant', 'tenant_name', row, { key: str(row.tenant_id), label: str(row.tenant_name), value: str(row.tenant_name) }),
    );
    await run(
      sql`select ${TENANT_COLUMNS}, ${STORE_COLUMNS} from stores st join tenants tn on tn.id = st.tenant_id
          where st.slug ilike ${like} escape '\\' order by ${rankBy(sql`st.slug`, term)} limit ${limit}`,
      (row) => hit('store', 'store_slug', row, { key: str(row.store_id), label: str(row.store_name), value: str(row.store_slug) }),
    );
    await run(
      sql`select ${TENANT_COLUMNS}, ${STORE_COLUMNS}, ss.slug as former_slug from store_slugs ss
          join stores st on st.id = ss.store_id join tenants tn on tn.id = st.tenant_id
          where not ss.is_current and ss.slug ilike ${like} escape '\\' order by ${rankBy(sql`ss.slug`, term)} limit ${limit}`,
      (row) => hit('store', 'store_former_slug', row, { key: str(row.store_id), label: str(row.store_name), value: str(row.former_slug) }),
    );
    await run(
      sql`select ${TENANT_COLUMNS}, ${STORE_COLUMNS} from stores st join tenants tn on tn.id = st.tenant_id
          where st.name ilike ${like} escape '\\' order by ${rankBy(sql`st.name`, term)} limit ${limit}`,
      (row) => hit('store', 'store_name', row, { key: str(row.store_id), label: str(row.store_name), value: str(row.store_name) }),
    );
    await run(
      sql`select ${TENANT_COLUMNS}, ${STORE_COLUMNS}, d.id as domain_id, d.hostname, d.status as domain_status from store_domains d
          join stores st on st.id = d.store_id join tenants tn on tn.id = d.tenant_id
          where d.hostname ilike ${hostLike} escape '\\' order by ${rankBy(sql`d.hostname`, host)} limit ${limit}`,
      (row) => hit('domain', 'domain_hostname', row, { key: str(row.domain_id), label: str(row.hostname), value: str(row.hostname), detail: str(row.domain_status) }),
    );
    await run(
      sql`select ${TENANT_COLUMNS}, ${STORE_COLUMNS}, o.origin from stores st
          cross join lateral unnest(case when st.external_frontend_url is null then st.allowed_origins else array_prepend(st.external_frontend_url, st.allowed_origins) end) as o(origin)
          join tenants tn on tn.id = st.tenant_id
          where o.origin ilike ${hostLike} escape '\\'
          order by (lower(o.origin) in (${term}, ${`https://${host}`}, ${`http://${host}`})) desc, length(o.origin), o.origin limit ${limit}`,
      (row) => hit('domain', 'allowed_origin', row, { key: `${str(row.store_id)}:${str(row.origin)}`, label: str(row.origin), value: str(row.origin) }),
    );
    const member = (field: 'member_email' | 'member_name') => (row: Row) => {
      const email = nullableText(row.email);
      const name = nullableText(row.name);
      return hit('member', field, row, {
        key: str(row.membership_id),
        label: email && name ? `${name} <${email}>` : (email ?? name ?? str(row.user_id)),
        value: field === 'member_email' ? (email ?? '') : (name ?? ''),
        detail: str(row.role),
      });
    };
    const members = (column: SQL) => sql`
      select ${TENANT_COLUMNS}, null as store_id, m.id as membership_id, m.role, u.id as user_id, u.email, u.name
      from memberships m join users u on u.id = m.user_id join tenants tn on tn.id = m.tenant_id
      where u.deleted_at is null and ${column} ilike ${like} escape '\\'
      order by ${rankBy(column, term)}, m.created_at limit ${limit}`;
    await run(members(sql`u.email`), member('member_email'));
    await run(members(sql`u.name`), member('member_name'));
    return hits;
  }
}
