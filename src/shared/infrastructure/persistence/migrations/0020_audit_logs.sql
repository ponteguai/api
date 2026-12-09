-- Audit log: who did what, when, to which entity. Append-only.
--
-- * The runtime role can only SELECT and INSERT: UPDATE/DELETE/TRUNCATE are revoked, no RLS policy allows them, and a
--   trigger refuses them for every role (a stolen or misconfigured role cannot rewrite history).
-- * The only way out is retention: `pnpm audit:purge` (owner role) deletes rows older than N days by switching on
--   `app.audit_purge` for its own transaction, which the trigger and the delete policy recognise.
-- * tenant_id is NULL only for platform-level events (platform admins, system jobs), written in the system scope.
-- * Rows are written in the same transaction as the audited change, so they exist if and only if the change committed.
-- * `changes` holds an allowlist of non-sensitive fields per entity (see modules/audit/domain/audit.ts), never secrets.

create table audit_logs (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid references tenants (id),
  store_id uuid,
  occurred_at timestamptz not null default now(),
  actor_type text not null check (actor_type in ('user', 'platform_admin', 'system', 'webhook')),
  actor_id text check (actor_id is null or char_length(actor_id) <= 100),
  actor_label text check (actor_label is null or char_length(actor_label) <= 120),
  action text not null check (char_length(action) <= 80 and action ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$'),
  entity_type text not null check (char_length(entity_type) <= 40),
  entity_id text check (entity_id is null or char_length(entity_id) <= 100),
  summary text not null check (char_length(summary) <= 300),
  changes jsonb,
  request_id text check (request_id is null or char_length(request_id) <= 100),
  ip text check (ip is null or char_length(ip) <= 64),
  user_agent text check (user_agent is null or char_length(user_agent) <= 200),
  constraint audit_logs_tenant_required check (tenant_id is not null or actor_type in ('platform_admin', 'system')),
  constraint audit_logs_changes_size check (changes is null or pg_column_size(changes) <= 8192)
);
create index audit_logs_tenant_time_idx on audit_logs (tenant_id, occurred_at desc, id);
create index audit_logs_time_idx on audit_logs (occurred_at desc, id);
create index audit_logs_entity_idx on audit_logs (tenant_id, entity_type, entity_id);
create index audit_logs_action_idx on audit_logs (tenant_id, action text_pattern_ops);

alter table audit_logs enable row level security;
alter table audit_logs force row level security;
-- A tenant reads its own rows; inserting is allowed in the tenant's scope or in the system scope (webhooks, admin, jobs)
create policy audit_tenant_read on audit_logs for select using (tenant_id = app_current_tenant());
create policy audit_system_read on audit_logs for select using (app_is_system());
create policy audit_insert on audit_logs for insert with check (tenant_id = app_current_tenant() or app_is_system());
-- Only the retention job (it must also be able to delete, i.e. have the privilege) switches this on
create policy audit_purge on audit_logs for delete using (current_setting('app.audit_purge', true) = 'on');

revoke update, delete, truncate on audit_logs from platform_app;

create function audit_logs_append_only() returns trigger
  language plpgsql
  as $$
begin
  if tg_op = 'DELETE' and current_setting('app.audit_purge', true) = 'on' then
    return old;
  end if;
  raise exception 'audit_logs is append-only (% refused)', tg_op using errcode = '42501';
end $$;

create trigger audit_logs_no_change before update or delete on audit_logs
  for each row execute function audit_logs_append_only();
create trigger audit_logs_no_truncate before truncate on audit_logs
  for each statement execute function audit_logs_append_only();
