-- Platform admin back-office: tenant suspension and the narrow system-scope policies the admin API needs.
--
-- * tenants.status active|suspended (+ reason, when, by whom). A suspended tenant's dashboard API answers 403
--   `tenant_suspended`, its storefront 404s, checkout and the AI worker stop; Stripe billing keeps running.
-- * Only the system scope may change the suspension columns: the runtime role has UPDATE on those four columns only,
--   the policy requires the system flag and a trigger refuses a status change from a tenant scope.
-- * System-scope SELECT policies (read-only) for the aggregates of the admin API: tenants, billing_fee_periods, refunds.
--   (memberships, stores, store_domains, orders, subscriptions, ai_jobs, users and audit_logs already have them.)
--   A request without the system flag still sees only its own tenant: see the database suite.

alter table tenants add column status text not null default 'active' check (status in ('active', 'suspended'));
alter table tenants add column suspended_reason text check (suspended_reason is null or char_length(suspended_reason) between 1 and 500);
alter table tenants add column suspended_at timestamptz;
alter table tenants add column suspended_by text check (suspended_by is null or char_length(suspended_by) <= 100);
alter table tenants add constraint tenants_suspension_consistent
  check ((status = 'suspended') = (suspended_at is not null and suspended_reason is not null));
create index tenants_status_idx on tenants (status) where status <> 'active';

revoke update on tenants from platform_app;
grant update (status, suspended_reason, suspended_at, suspended_by) on tenants to platform_app;

create policy tenants_system_read on tenants for select using (app_is_system());
create policy tenants_system_update on tenants for update using (app_is_system()) with check (app_is_system());

create function tenants_suspension_system_only() returns trigger
  language plpgsql
  as $$
begin
  if (new.status, new.suspended_reason, new.suspended_at, new.suspended_by) is distinct from
     (old.status, old.suspended_reason, old.suspended_at, old.suspended_by) and not app_is_system() then
    raise exception 'tenant suspension can only be changed by the platform (system scope)' using errcode = '42501';
  end if;
  return new;
end $$;
create trigger tenants_suspension_guard before update on tenants
  for each row execute function tenants_suspension_system_only();

create policy billing_fee_periods_system_read on billing_fee_periods for select using (app_is_system());
create policy refunds_system_read on refunds for select using (app_is_system());
