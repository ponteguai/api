-- Tenant deletion by the platform admin (also how LGPD erasure requests for a whole company are served).
--
-- * tenant_deletions: one row per deleted (or being deleted) tenant, PLATFORM-level (no foreign key: it outlives the tenant). It is
--   the resumable progress of the deletion (`completed_steps`, `status`, `last_error`) and, once done, the minimal record that is
--   kept on purpose: tenant id and name, which platform admin asked, when it started and finished, and counts. No personal data.
--   RLS enabled and forced: only the system scope inserts and updates; a tenant scope may read its own row (the guards below need
--   it while the data is deleted in that scope). The runtime role cannot delete it.
-- * purge_tenant_audit_logs(tenant): the audit log stays append-only for the runtime role. This SECURITY DEFINER function (owned by
--   the migration owner, like `pnpm audit:purge`) switches on `app.audit_purge` for one statement and deletes the audit entries of
--   ONE tenant, only from that tenant's own scope and only while its deletion is running. Platform-level entries (tenant_id null)
--   are never touched.
-- * Deleting a `tenants` row now requires a running deletion of a suspended tenant (trigger), whatever the role.

create table tenant_deletions (
  tenant_id uuid primary key,
  tenant_name text not null check (char_length(tenant_name) between 1 and 120),
  requested_by text not null check (char_length(requested_by) between 1 and 100),
  status text not null default 'running' check (status in ('running', 'failed', 'completed')),
  completed_steps text[] not null default '{}' check (cardinality(completed_steps) <= 20),
  report jsonb not null default '{}'::jsonb check (jsonb_typeof(report) = 'object' and pg_column_size(report) <= 4096),
  last_error text check (last_error is null or char_length(last_error) <= 500),
  attempts integer not null default 1 check (attempts >= 0),
  requested_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  completed_at timestamptz,
  constraint tenant_deletions_completed_consistent check ((status = 'completed') = (completed_at is not null))
);
create index tenant_deletions_status_idx on tenant_deletions (status, updated_at) where status <> 'completed';

alter table tenant_deletions enable row level security;
alter table tenant_deletions force row level security;
create policy tenant_deletions_read on tenant_deletions for select using (app_is_system() or tenant_id = app_current_tenant());
create policy tenant_deletions_system_insert on tenant_deletions for insert with check (app_is_system());
create policy tenant_deletions_system_update on tenant_deletions for update using (app_is_system()) with check (app_is_system());
revoke delete, truncate on tenant_deletions from platform_app;

create function purge_tenant_audit_logs(p_tenant uuid) returns bigint
  language plpgsql
  security definer
  set search_path = public, pg_temp
  as $$
declare
  removed bigint;
begin
  if p_tenant is null or p_tenant is distinct from app_current_tenant() then
    raise exception 'the audit log of a tenant can only be purged from that tenant''s scope' using errcode = '42501';
  end if;
  -- Already deleted (a retried run): its entries went with it, since they reference the tenant
  if not exists (select 1 from tenants where id = p_tenant) then
    return 0;
  end if;
  if not exists (
    select 1 from tenant_deletions d join tenants t on t.id = d.tenant_id
    where d.tenant_id = p_tenant and d.status = 'running' and t.status = 'suspended'
  ) then
    raise exception 'the audit log of a tenant can only be purged while its deletion is running' using errcode = '42501';
  end if;
  perform set_config('app.audit_purge', 'on', true);
  delete from audit_logs where tenant_id = p_tenant;
  get diagnostics removed = row_count;
  perform set_config('app.audit_purge', 'off', true);
  return removed;
end $$;

revoke all on function purge_tenant_audit_logs(uuid) from public;
grant execute on function purge_tenant_audit_logs(uuid) to platform_app;

-- The other rows the runtime role may never delete: the tenant's plan grants (history, 0003) and the announcement deliveries
-- addressed to it (they hold e-mail addresses, 0004; the announcement and its counts stay). Same guards as the audit purge.
create policy announcement_deliveries_tenant_purge on announcement_deliveries for delete
  using (tenant_id = app_current_tenant() and current_setting('app.tenant_purge', true) = 'on');

create function purge_tenant_platform_rows(p_tenant uuid) returns bigint
  language plpgsql
  security definer
  set search_path = public, pg_temp
  as $$
declare
  removed bigint := 0;
  batch bigint;
begin
  if p_tenant is null or p_tenant is distinct from app_current_tenant() then
    raise exception 'the rows of a tenant can only be purged from that tenant''s scope' using errcode = '42501';
  end if;
  if not exists (select 1 from tenants where id = p_tenant) then
    return 0;
  end if;
  if not exists (
    select 1 from tenant_deletions d join tenants t on t.id = d.tenant_id
    where d.tenant_id = p_tenant and d.status = 'running' and t.status = 'suspended'
  ) then
    raise exception 'the rows of a tenant can only be purged while its deletion is running' using errcode = '42501';
  end if;
  perform set_config('app.tenant_purge', 'on', true);
  delete from plan_grants where tenant_id = p_tenant;
  get diagnostics batch = row_count;
  removed := removed + batch;
  delete from announcement_deliveries where tenant_id = p_tenant;
  get diagnostics batch = row_count;
  removed := removed + batch;
  perform set_config('app.tenant_purge', 'off', true);
  return removed;
end $$;

revoke all on function purge_tenant_platform_rows(uuid) from public;
grant execute on function purge_tenant_platform_rows(uuid) to platform_app;

create function tenants_delete_guard() returns trigger
  language plpgsql
  as $$
begin
  if old.status <> 'suspended' or not exists (select 1 from tenant_deletions d where d.tenant_id = old.id and d.status = 'running') then
    raise exception 'a tenant can only be deleted through the platform deletion (suspended, deletion running)' using errcode = '42501';
  end if;
  return old;
end $$;

create trigger tenants_delete_guard before delete on tenants
  for each row execute function tenants_delete_guard();
