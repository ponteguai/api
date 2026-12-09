-- Payments (payment links created with the tenant's own gateway account) and webhook idempotency.

create table payments (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants (id),
  order_id uuid not null,
  store_id uuid not null,
  provider text not null check (provider in ('pagarme')),
  provider_link_id text,
  provider_order_id text,
  checkout_url text,
  status text not null check (status in ('pending', 'paid', 'failed', 'canceled', 'refunded')),
  amount_cents bigint not null check (amount_cents >= 0),
  expires_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint payments_tenant_id_id_key unique (tenant_id, id),
  constraint payments_order_fk foreign key (tenant_id, order_id) references orders (tenant_id, id),
  constraint payments_store_fk foreign key (tenant_id, store_id) references stores (tenant_id, id)
);
create index payments_order_idx on payments (order_id, created_at desc);
create index payments_provider_order_idx on payments (provider, provider_order_id) where provider_order_id is not null;

create table webhook_events (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants (id),
  provider text not null,
  event_id text not null,
  event_type text not null,
  received_at timestamptz not null default now(),
  constraint webhook_events_provider_event_key unique (provider, event_id)
);

alter table payments enable row level security;
alter table payments force row level security;
alter table webhook_events enable row level security;
alter table webhook_events force row level security;

create policy tenant_isolation on payments
  using (tenant_id = app_current_tenant())
  with check (tenant_id = app_current_tenant());
create policy tenant_isolation on webhook_events
  using (tenant_id = app_current_tenant())
  with check (tenant_id = app_current_tenant());

-- Incoming webhooks carry only the store id: the tenant is discovered from the credentials row.
create policy payment_credentials_system_read on payment_credentials for select
  using (app_is_system());
