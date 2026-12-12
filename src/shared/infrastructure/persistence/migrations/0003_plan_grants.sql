-- Plans granted by the platform admin without Stripe (courtesy, partnership, test companies), with an optional expiry.
--
-- * One row per grant, never deleted: the history stays. A grant is ACTIVE while it is not revoked, has started and has not
--   expired; an active grant decides the tenant's plan (limits, AI replies) ahead of its Stripe subscription and of the
--   default plan. The Stripe subscription (and the revenue fee added to its invoices) is left untouched by a grant.
-- * At most one OPEN (not revoked) grant per tenant. A new grant closes the open one (revoked_at = now) in the same
--   transaction; a grant that expired on its own stays open until then (its status is computed from expires_at).
-- * plan_key references billing_plans.key (plans are never deleted). New grants must use an active, non-default plan; a
--   grant whose plan is archived later keeps serving the tenant, like the plan's subscribers.
-- * Tenant table: RLS enabled and forced. The tenant scope can only READ its own grants (entitlement checks run there);
--   writes need the system scope (platform admin), enforced by restrictive policies and column grants.

create table plan_grants (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants (id),
  plan_key text not null references billing_plans (key),
  reason text not null check (char_length(reason) between 3 and 500),
  -- Clerk user id of the platform admin
  granted_by text not null check (char_length(granted_by) between 1 and 100),
  starts_at timestamptz not null default now(),
  expires_at timestamptz,
  revoked_at timestamptz,
  revoked_by text check (revoked_by is null or char_length(revoked_by) between 1 and 100),
  created_at timestamptz not null default now(),
  constraint plan_grants_window_check check (expires_at is null or expires_at > starts_at),
  constraint plan_grants_revoked_consistent check ((revoked_at is null) = (revoked_by is null))
);

create unique index plan_grants_one_open on plan_grants (tenant_id) where revoked_at is null;
create index plan_grants_tenant_idx on plan_grants (tenant_id, created_at desc);

alter table plan_grants enable row level security;
alter table plan_grants force row level security;

create policy tenant_isolation on plan_grants
  using (tenant_id = app_current_tenant())
  with check (tenant_id = app_current_tenant());

-- The admin API reads and writes grants across tenants in the system scope
create policy plan_grants_system_read on plan_grants for select using (app_is_system());
create policy plan_grants_system_insert on plan_grants for insert with check (app_is_system());
create policy plan_grants_system_update on plan_grants for update using (app_is_system()) with check (app_is_system());

-- A tenant scope must never grant itself a plan: every write also needs the system flag
create policy plan_grants_write_system_only on plan_grants as restrictive for insert with check (app_is_system());
create policy plan_grants_update_system_only on plan_grants as restrictive for update using (app_is_system()) with check (app_is_system());

revoke update, delete, truncate on plan_grants from platform_app;
grant select, insert on plan_grants to platform_app;
grant update (revoked_at, revoked_by) on plan_grants to platform_app;
