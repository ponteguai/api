-- Subscription plans live in the database and are managed by the platform admin (`/v1/admin/billing/plans`), replacing the
-- BILLING_PLANS / BILLING_TRIAL_DAYS environment variables. Tenants' subscriptions stay in Stripe.
--
-- * billing_plans / billing_plan_prices are PLATFORM-level tables (no tenant_id): every tenant may read them (plan names, fees
--   and prices are not secret: it is what the billing screen shows) but only the system scope (the platform admin API, the
--   import CLI) may write them. RLS is enabled and forced; there is no DELETE policy and the privilege is revoked: plans are
--   archived, never deleted, so subscriptions can always be resolved to a plan.
-- * Exactly one default plan (partial unique index): it applies to tenants without a paid subscription, never has a price,
--   can be edited but never archived. A plan's key and the default flag never change after creation (trigger).
-- * A plan has at most one `current` price (partial unique index). Stripe prices are immutable: a price change is a new Stripe
--   price, the old one is `retired` but still belongs to the plan, so subscribers grandfathered on it keep resolving to it.
-- * subscriptions.stripe_price_id remembers the price a tenant actually subscribed to (MRR is computed from it, not from the
--   plan's current price). Existing rows stay NULL until their next Stripe sync; NULL counts as the plan's OLDEST price (those
--   subscriptions were made before prices could change).

create table billing_plans (
  id uuid primary key default gen_random_uuid(),
  key text not null check (key ~ '^[a-z0-9][a-z0-9_-]{1,30}$'),
  name text not null check (char_length(name) between 1 and 60),
  description text check (description is null or char_length(description) <= 300),
  fee_bps integer not null default 0 check (fee_bps between 0 and 10000),
  limits jsonb not null default '{"stores": null, "members": null}'::jsonb,
  trial_days integer not null default 0 check (trial_days between 0 and 90),
  is_default boolean not null default false,
  status text not null default 'active' check (status in ('active', 'archived')),
  sort_order integer not null default 0,
  stripe_product_id text check (stripe_product_id is null or char_length(stripe_product_id) <= 100),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint billing_plans_key_key unique (key),
  constraint billing_plans_default_active check (not is_default or status = 'active'),
  constraint billing_plans_default_free check (not is_default or trial_days = 0),
  constraint billing_plans_limits_shape check (
    jsonb_typeof(limits) = 'object'
    and limits ? 'stores'
    and limits ? 'members'
    and (limits - 'stores' - 'members') = '{}'::jsonb
    and jsonb_typeof(limits -> 'stores') in ('number', 'null')
    and jsonb_typeof(limits -> 'members') in ('number', 'null')
  )
);
create unique index billing_plans_one_default on billing_plans ((true)) where is_default;

create table billing_plan_prices (
  id uuid primary key default gen_random_uuid(),
  plan_id uuid not null references billing_plans (id),
  stripe_price_id text not null check (stripe_price_id ~ '^price_[A-Za-z0-9_]+$'),
  amount_cents integer not null check (amount_cents > 0),
  currency text not null default 'brl' check (currency = 'brl'),
  interval text not null default 'month' check (interval = 'month'),
  status text not null default 'current' check (status in ('current', 'retired')),
  created_at timestamptz not null default now(),
  retired_at timestamptz,
  constraint billing_plan_prices_stripe_key unique (stripe_price_id),
  constraint billing_plan_prices_retired_consistent check ((status = 'retired') = (retired_at is not null))
);
create index billing_plan_prices_plan_idx on billing_plan_prices (plan_id);
create unique index billing_plan_prices_one_current on billing_plan_prices (plan_id) where status = 'current';

create function billing_plans_identity_guard() returns trigger
  language plpgsql
  as $$
begin
  if new.key is distinct from old.key then
    raise exception 'a plan key never changes' using errcode = '23514';
  end if;
  if new.is_default is distinct from old.is_default then
    raise exception 'the default plan flag never changes' using errcode = '23514';
  end if;
  return new;
end $$;
create trigger billing_plans_identity before update on billing_plans
  for each row execute function billing_plans_identity_guard();

create function billing_plan_prices_guard() returns trigger
  language plpgsql
  as $$
begin
  if tg_op = 'INSERT' then
    if (select is_default from billing_plans where id = new.plan_id) then
      raise exception 'the default plan has no price' using errcode = '23514';
    end if;
    return new;
  end if;
  -- A Stripe price is immutable: only its status (current -> retired) may change
  if (new.plan_id, new.stripe_price_id, new.amount_cents, new.currency, new.interval, new.created_at) is distinct from
     (old.plan_id, old.stripe_price_id, old.amount_cents, old.currency, old.interval, old.created_at) or
     (old.status = 'retired' and new.status <> 'retired') then
    raise exception 'a plan price can only be retired' using errcode = '23514';
  end if;
  return new;
end $$;
create trigger billing_plan_prices_rules before insert or update on billing_plan_prices
  for each row execute function billing_plan_prices_guard();

alter table billing_plans enable row level security;
alter table billing_plans force row level security;
alter table billing_plan_prices enable row level security;
alter table billing_plan_prices force row level security;

create policy plans_read on billing_plans for select using (true);
create policy plans_system_insert on billing_plans for insert with check (app_is_system());
create policy plans_system_update on billing_plans for update using (app_is_system()) with check (app_is_system());
create policy plan_prices_read on billing_plan_prices for select using (true);
create policy plan_prices_system_insert on billing_plan_prices for insert with check (app_is_system());
create policy plan_prices_system_update on billing_plan_prices for update using (app_is_system()) with check (app_is_system());

revoke delete, truncate on billing_plans from platform_app;
revoke delete, truncate on billing_plan_prices from platform_app;

alter table subscriptions add column stripe_price_id text;

-- Out of the box billing works with one default plan the admin then edits: no fee, no limits, no trial
select set_config('app.system', 'on', true);
insert into billing_plans (key, name, description, fee_bps, limits, trial_days, is_default, status, sort_order)
values ('default', 'Padrão', 'Plano de quem não tem assinatura paga', 0, '{"stores": null, "members": null}'::jsonb, 0, true, 'active', 0);
select set_config('app.system', 'off', true);
