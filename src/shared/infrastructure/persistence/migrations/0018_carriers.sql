-- Carriers: an optional catalog code on shipments (the free-text carrier name stays), a timeline of events per shipment,
-- and the bookkeeping for integrations (webhooks and the optional tracking poller).

alter table shipments
  add column carrier_code text check (carrier_code is null or carrier_code ~ '^[a-z0-9_]{2,30}$'),
  add column tracking_synced_at timestamptz;

create index shipments_carrier_tracking_idx on shipments (carrier_code, tracking_code)
  where carrier_code is not null and tracking_code is not null;
create index shipments_sync_idx on shipments (tracking_synced_at nulls first)
  where carrier_code is not null and tracking_code is not null and status in ('posted', 'in_transit');

-- Integrations find shipments by carrier + tracking code before the tenant is known (webhooks, poller)
create policy shipments_system_read on shipments for select using (app_is_system());

-- Per-tenant carrier API credentials live next to the payment gateway keys (same envelope encryption), provider `carrier:<code>`
alter table payment_credentials drop constraint payment_credentials_provider_check;
alter table payment_credentials add constraint payment_credentials_provider_check
  check (provider = 'pagarme' or provider ~ '^carrier:[a-z0-9_]{2,30}$');

-- source: manual | carrier:<code> (polled) | webhook:<code>; external_id dedupes what a carrier sends twice
create table shipment_events (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants (id),
  shipment_id uuid not null,
  occurred_at timestamptz not null,
  status text check (status is null or status in ('pending', 'posted', 'in_transit', 'delivered', 'failed', 'cancelled')),
  description text not null check (char_length(description) between 1 and 500),
  location text check (location is null or char_length(location) <= 200),
  source text not null check (source ~ '^(manual|carrier:[a-z0-9_]{2,30}|webhook:[a-z0-9_]{2,30})$'),
  external_id text check (external_id is null or char_length(external_id) between 1 and 200),
  visible_to_buyer boolean not null default true,
  raw jsonb check (raw is null or pg_column_size(raw) <= 8192),
  created_at timestamptz not null default now(),
  constraint shipment_events_shipment_fk foreign key (tenant_id, shipment_id)
    references shipments (tenant_id, id) on delete cascade
);
create unique index shipment_events_external_key on shipment_events (shipment_id, external_id) where external_id is not null;
create index shipment_events_timeline_idx on shipment_events (shipment_id, occurred_at desc, created_at desc);

alter table shipment_events enable row level security;
alter table shipment_events force row level security;
create policy tenant_isolation on shipment_events
  using (tenant_id = app_current_tenant())
  with check (tenant_id = app_current_tenant());
