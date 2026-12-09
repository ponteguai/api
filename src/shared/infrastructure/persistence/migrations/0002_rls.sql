-- Row-level security: tenant isolation is enforced by the database, not only by application code.
-- The application sets `app.tenant_id` per transaction (set_config(..., true)).
-- Missing context => app_current_tenant() is null => no rows visible, no rows writable (fail closed).

create function app_current_tenant() returns uuid
  language sql stable
  as $$ select nullif(current_setting('app.tenant_id', true), '')::uuid $$;

do $$
declare
  t text;
begin
  foreach t in array array[
    'stores', 'customers', 'products', 'orders', 'order_items',
    'shipments', 'shipment_items', 'payment_credentials'
  ] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format(
      'create policy tenant_isolation on %I using (tenant_id = app_current_tenant()) with check (tenant_id = app_current_tenant())',
      t
    );
  end loop;
end $$;

alter table tenants enable row level security;
alter table tenants force row level security;
create policy tenant_isolation on tenants
  using (id = app_current_tenant())
  with check (id = app_current_tenant());

-- Runtime role: DML only, never DDL, never BYPASSRLS (created outside migrations).
grant usage on schema public to platform_app;
grant select, insert, update, delete on all tables in schema public to platform_app;
grant execute on function app_current_tenant() to platform_app;
alter default privileges in schema public grant select, insert, update, delete on tables to platform_app;

-- Supabase exposes `public` through PostgREST for anon/authenticated. This API is the only
-- entry point, so those roles get no access (and no policies exist for them).
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on all tables in schema public from anon;
    revoke all on all functions in schema public from anon;
    alter default privileges in schema public revoke all on tables from anon;
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    revoke all on all tables in schema public from authenticated;
    revoke all on all functions in schema public from authenticated;
    alter default privileges in schema public revoke all on tables from authenticated;
  end if;
end $$;
