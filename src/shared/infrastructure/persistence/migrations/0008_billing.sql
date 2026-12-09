-- Platform billing (Stripe): tenant subscriptions and the ledger of revenue-based fees added to renewal invoices.

alter table orders add column paid_at timestamptz;
update orders set paid_at = updated_at where status in ('paid', 'in_fulfillment', 'completed');
create index orders_tenant_paid_idx on orders (tenant_id, paid_at) where paid_at is not null;

create table subscriptions (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants (id),
  stripe_customer_id text not null,
  stripe_subscription_id text,
  plan_key text,
  status text not null default 'none'
    check (status in ('none', 'incomplete', 'incomplete_expired', 'trialing', 'active', 'past_due', 'canceled', 'unpaid', 'paused')),
  currency text,
  -- Start of the subscription: the revenue fee is counted from here (and from each renewal after it)
  started_at timestamptz,
  current_period_start timestamptz,
  current_period_end timestamptz,
  cancel_at_period_end boolean not null default false,
  -- Set once the last period's fee was settled after the subscription ended
  final_settled_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint subscriptions_tenant_key unique (tenant_id),
  constraint subscriptions_customer_key unique (stripe_customer_id),
  constraint subscriptions_subscription_key unique (stripe_subscription_id)
);

-- One row per settled window. `stripe_invoice_id` is the renewal invoice the fee was added to
-- (or `final:<subscription>` for the settlement after cancellation): it makes every fee idempotent.
create table billing_fee_periods (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants (id),
  stripe_invoice_id text not null,
  kind text not null check (kind in ('renewal', 'final')),
  period_start timestamptz not null,
  period_end timestamptz not null,
  revenue_cents bigint not null check (revenue_cents >= 0),
  fee_bps integer not null check (fee_bps between 0 and 10000),
  fee_cents bigint not null check (fee_cents >= 0),
  currency text,
  status text not null check (status in ('invoiced', 'paid', 'waived')),
  stripe_invoice_item_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint billing_fee_periods_invoice_key unique (stripe_invoice_id),
  constraint billing_fee_periods_window_check check (period_end >= period_start)
);
create index billing_fee_periods_tenant_idx on billing_fee_periods (tenant_id, period_end desc);

alter table subscriptions enable row level security;
alter table subscriptions force row level security;
alter table billing_fee_periods enable row level security;
alter table billing_fee_periods force row level security;

create policy tenant_isolation on subscriptions
  using (tenant_id = app_current_tenant())
  with check (tenant_id = app_current_tenant());
create policy tenant_isolation on billing_fee_periods
  using (tenant_id = app_current_tenant())
  with check (tenant_id = app_current_tenant());

-- Stripe webhooks identify the customer; the tenant is discovered from it.
create policy subscriptions_system_read on subscriptions for select using (app_is_system());
