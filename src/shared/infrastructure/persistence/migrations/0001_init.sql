-- Baseline schema of the platform: one migration that creates everything from scratch.
--
-- It is the concatenation, in order, of the 27 incremental migrations written during development (init, row level security,
-- identity, payments, domains, storefront, assistant, billing, store settings, shipping address, item position, theme, ai jobs,
-- readable migrations table, notification ledger, buyer notifications, products system read, carriers, refunds, audit logs,
-- platform admin, MCP AI access, Vercel domains, store test mode, billing plans, plan usage limits, channel instance token)
-- squashed before the first deployment, because no database had run them yet. Every later change is a new file (0002_...).
--
-- The section banners keep the origin of each part. The file runs in ONE transaction (see migrate.ts).

-- ======================================================================================================
-- 0001_init.sql
-- ======================================================================================================
-- Core schema. Every tenant-owned table carries tenant_id and references its parents through
-- composite (tenant_id, id) foreign keys so a row can never point at another tenant's data.
-- Money is stored as integer cents (bigint).

create table tenants (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(name) between 2 and 120),
  created_at timestamptz not null default now()
);

create table stores (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants (id),
  name text not null check (char_length(name) between 2 and 120),
  slug text not null check (slug ~ '^[a-z0-9](?:[a-z0-9-]{1,38})[a-z0-9]$'),
  status text not null default 'active' check (status in ('active', 'suspended')),
  created_at timestamptz not null default now(),
  constraint stores_slug_key unique (slug),
  constraint stores_tenant_id_id_key unique (tenant_id, id)
);

create table customers (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants (id),
  name text not null check (char_length(name) between 1 and 200),
  phone text,
  email text,
  kind text not null default 'retail' check (kind in ('retail', 'wholesale')),
  created_at timestamptz not null default now(),
  constraint customers_tenant_id_id_key unique (tenant_id, id)
);
create index customers_tenant_name_idx on customers (tenant_id, name);

create table products (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants (id),
  sku text not null,
  name text not null check (char_length(name) between 1 and 200),
  description text,
  retail_price_cents bigint not null check (retail_price_cents >= 0),
  wholesale_price_cents bigint check (wholesale_price_cents >= 0),
  active boolean not null default true,
  created_at timestamptz not null default now(),
  constraint products_tenant_id_id_key unique (tenant_id, id),
  constraint products_tenant_sku_key unique (tenant_id, sku)
);
create index products_tenant_name_idx on products (tenant_id, name);

create table orders (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants (id),
  store_id uuid not null,
  customer_id uuid not null,
  status text not null check (status in ('pending_payment', 'paid', 'in_fulfillment', 'completed', 'cancelled')),
  total_cents bigint not null check (total_cents >= 0),
  notes text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint orders_tenant_id_id_key unique (tenant_id, id),
  constraint orders_store_fk foreign key (tenant_id, store_id) references stores (tenant_id, id),
  constraint orders_customer_fk foreign key (tenant_id, customer_id) references customers (tenant_id, id)
);
create index orders_tenant_created_idx on orders (tenant_id, created_at desc);
create index orders_tenant_status_idx on orders (tenant_id, status);

create table order_items (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants (id),
  order_id uuid not null,
  product_id uuid,
  description text not null check (char_length(description) between 1 and 300),
  quantity integer not null check (quantity > 0),
  unit_price_cents bigint not null check (unit_price_cents >= 0),
  constraint order_items_tenant_id_id_key unique (tenant_id, id),
  constraint order_items_order_fk foreign key (tenant_id, order_id) references orders (tenant_id, id) on delete cascade,
  constraint order_items_product_fk foreign key (tenant_id, product_id) references products (tenant_id, id)
);
create index order_items_order_idx on order_items (order_id);

create table shipments (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants (id),
  order_id uuid not null,
  carrier text,
  tracking_code text,
  status text not null default 'pending'
    check (status in ('pending', 'posted', 'in_transit', 'delivered', 'failed', 'cancelled')),
  estimated_delivery_date date,
  contact_name text,
  contact_phone text,
  notes text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint shipments_tenant_id_id_key unique (tenant_id, id),
  constraint shipments_order_fk foreign key (tenant_id, order_id) references orders (tenant_id, id) on delete cascade
);
create index shipments_order_idx on shipments (order_id);
create index shipments_tenant_tracking_idx on shipments (tenant_id, tracking_code) where tracking_code is not null;

create table shipment_items (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants (id),
  shipment_id uuid not null,
  order_item_id uuid not null,
  quantity integer not null check (quantity > 0),
  constraint shipment_items_unique unique (shipment_id, order_item_id),
  constraint shipment_items_shipment_fk foreign key (tenant_id, shipment_id) references shipments (tenant_id, id) on delete cascade,
  constraint shipment_items_order_item_fk foreign key (tenant_id, order_item_id) references order_items (tenant_id, id)
);
create index shipment_items_order_item_idx on shipment_items (order_item_id);

-- Payment gateway credentials supplied by the tenant (BYO). The secret key is stored encrypted
-- (envelope encryption in the application); the webhook password only as a hash.
create table payment_credentials (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants (id),
  store_id uuid not null,
  provider text not null check (provider in ('pagarme')),
  secret_ciphertext text not null,
  public_key text,
  webhook_username text not null,
  webhook_password_hash text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint payment_credentials_store_provider_key unique (store_id, provider),
  constraint payment_credentials_store_fk foreign key (tenant_id, store_id) references stores (tenant_id, id)
);

-- ======================================================================================================
-- 0002_rls.sql
-- ======================================================================================================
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

-- ======================================================================================================
-- 0003_identity.sql
-- ======================================================================================================
-- Identity: users (synced from Clerk), tenant memberships with roles, and invitations.

create function app_current_user() returns uuid
  language sql stable
  as $$ select nullif(current_setting('app.user_id', true), '')::uuid $$;

-- Privileged scope for flows that legitimately cross tenants (identity sync, invitation lookup by token).
create function app_is_system() returns boolean
  language sql stable
  as $$ select coalesce(current_setting('app.system', true), '') = 'on' $$;

grant execute on function app_current_user() to platform_app;
grant execute on function app_is_system() to platform_app;

create table users (
  id uuid primary key default gen_random_uuid(),
  clerk_user_id text not null,
  email text check (email is null or email = lower(email)),
  email_verified boolean not null default false,
  name text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  constraint users_clerk_user_id_key unique (clerk_user_id)
);

create table memberships (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants (id),
  user_id uuid not null references users (id),
  role text not null check (role in ('owner', 'admin', 'operator', 'support')),
  created_at timestamptz not null default now(),
  constraint memberships_tenant_user_key unique (tenant_id, user_id),
  constraint memberships_tenant_id_id_key unique (tenant_id, id)
);
create index memberships_user_idx on memberships (user_id);

create table invitations (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants (id),
  email text not null check (email = lower(email)),
  role text not null check (role in ('admin', 'operator', 'support')),
  token_hash text not null,
  invited_by uuid not null references users (id),
  expires_at timestamptz not null,
  accepted_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default now(),
  constraint invitations_token_hash_key unique (token_hash),
  constraint invitations_tenant_id_id_key unique (tenant_id, id)
);
create unique index invitations_pending_email_key
  on invitations (tenant_id, email)
  where accepted_at is null and revoked_at is null;

alter table users enable row level security;
alter table users force row level security;
alter table memberships enable row level security;
alter table memberships force row level security;
alter table invitations enable row level security;
alter table invitations force row level security;

-- A user sees themself and the users that share the current tenant.
create policy users_select on users for select
  using (
    id = app_current_user()
    or app_is_system()
    or exists (select 1 from memberships m where m.user_id = users.id and m.tenant_id = app_current_tenant())
  );
create policy users_system_write on users for all
  using (app_is_system())
  with check (app_is_system());

create policy tenant_isolation on memberships
  using (tenant_id = app_current_tenant())
  with check (tenant_id = app_current_tenant());
-- Lets a user list their own memberships across tenants (tenant switcher, access checks).
create policy memberships_own_select on memberships for select
  using (user_id = app_current_user());
-- Needed when a Clerk user is deleted (memberships are removed across tenants).
create policy memberships_system on memberships for all
  using (app_is_system())
  with check (app_is_system());

create policy tenant_isolation on invitations
  using (tenant_id = app_current_tenant())
  with check (tenant_id = app_current_tenant());
create policy invitations_system on invitations for all
  using (app_is_system())
  with check (app_is_system());

-- Members can read the tenants they belong to without a tenant context.
create policy tenants_member_select on tenants for select
  using (exists (select 1 from memberships m where m.tenant_id = tenants.id and m.user_id = app_current_user()));

-- ======================================================================================================
-- 0004_payments.sql
-- ======================================================================================================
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

-- ======================================================================================================
-- 0005_domains.sql
-- ======================================================================================================
-- Store slugs registry (current and historical, globally unique so old links can redirect and nobody can reuse them)
-- and store domains (custom hostnames).

create table store_slugs (
  slug text primary key check (slug ~ '^[a-z0-9](?:[a-z0-9-]{1,38})[a-z0-9]$'),
  tenant_id uuid not null references tenants (id),
  store_id uuid not null,
  is_current boolean not null default true,
  created_at timestamptz not null default now(),
  constraint store_slugs_store_fk foreign key (tenant_id, store_id) references stores (tenant_id, id)
);
create unique index store_slugs_current_key on store_slugs (store_id) where is_current;

insert into store_slugs (slug, tenant_id, store_id)
select slug, tenant_id, id from stores;

create table store_domains (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants (id),
  store_id uuid not null,
  hostname text not null check (hostname = lower(hostname) and char_length(hostname) <= 253),
  status text not null default 'pending' check (status in ('pending', 'active', 'failed')),
  provider text not null check (provider in ('manual', 'cloudflare')),
  provider_id text,
  dns_records jsonb not null default '[]'::jsonb,
  last_error text,
  verified_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint store_domains_hostname_key unique (hostname),
  constraint store_domains_store_fk foreign key (tenant_id, store_id) references stores (tenant_id, id) on delete cascade
);
create index store_domains_store_idx on store_domains (store_id);

alter table store_slugs enable row level security;
alter table store_slugs force row level security;
alter table store_domains enable row level security;
alter table store_domains force row level security;

create policy tenant_isolation on store_slugs
  using (tenant_id = app_current_tenant())
  with check (tenant_id = app_current_tenant());
create policy tenant_isolation on store_domains
  using (tenant_id = app_current_tenant())
  with check (tenant_id = app_current_tenant());

-- Public storefront resolution (host or slug -> store) runs before any tenant is known.
create policy stores_system_read on stores for select using (app_is_system());
create policy store_slugs_system_read on store_slugs for select using (app_is_system());
create policy store_domains_system_read on store_domains for select using (app_is_system());

-- ======================================================================================================
-- 0006_storefront.sql
-- ======================================================================================================
-- Storefront: per-store catalog, product images, customer order access tokens and checkout idempotency.

alter table products add column image_urls jsonb not null default '[]'::jsonb;

-- Which products each store publishes (the catalog is shared per tenant), with an optional store-specific price.
create table store_products (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants (id),
  store_id uuid not null,
  product_id uuid not null,
  price_cents bigint check (price_cents >= 0),
  position integer not null default 0,
  visible boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint store_products_store_product_key unique (store_id, product_id),
  constraint store_products_store_fk foreign key (tenant_id, store_id) references stores (tenant_id, id) on delete cascade,
  constraint store_products_product_fk foreign key (tenant_id, product_id) references products (tenant_id, id) on delete cascade
);
create index store_products_store_idx on store_products (store_id, position);

-- Capability token a customer uses to follow an order (only its hash is stored).
alter table orders add column public_token_hash text;
create unique index orders_public_token_hash_key on orders (public_token_hash) where public_token_hash is not null;

create table checkout_requests (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants (id),
  store_id uuid not null,
  idempotency_key text not null check (char_length(idempotency_key) between 8 and 100),
  order_id uuid not null,
  token_ciphertext text not null,
  created_at timestamptz not null default now(),
  constraint checkout_requests_key unique (store_id, idempotency_key),
  constraint checkout_requests_order_fk foreign key (tenant_id, order_id) references orders (tenant_id, id) on delete cascade
);

alter table store_products enable row level security;
alter table store_products force row level security;
alter table checkout_requests enable row level security;
alter table checkout_requests force row level security;

create policy tenant_isolation on store_products
  using (tenant_id = app_current_tenant())
  with check (tenant_id = app_current_tenant());
create policy tenant_isolation on checkout_requests
  using (tenant_id = app_current_tenant())
  with check (tenant_id = app_current_tenant());

-- Customers reach their order through the token, before the tenant is known.
create policy orders_system_read on orders for select using (app_is_system());

-- ======================================================================================================
-- 0007_assistant.sql
-- ======================================================================================================
-- WhatsApp channels (Evolution API), AI agents, conversations and the order requests agents raise for staff approval.

create table agents (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants (id),
  name text not null check (char_length(name) between 1 and 100),
  system_prompt text not null default '' check (char_length(system_prompt) <= 8000),
  model text check (model is null or char_length(model) <= 100),
  temperature numeric(3, 2) not null default 0.3 check (temperature between 0 and 1),
  enabled_tools jsonb not null default '[]'::jsonb,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint agents_tenant_id_id_key unique (tenant_id, id)
);

create table channels (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants (id),
  store_id uuid not null,
  name text not null check (char_length(name) between 1 and 100),
  provider text not null check (provider in ('evolution')),
  integration text not null check (integration in ('baileys', 'cloud')),
  instance_name text not null,
  status text not null default 'created' check (status in ('created', 'connecting', 'connected', 'disconnected')),
  phone_number text,
  webhook_secret_hash text not null,
  agent_id uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint channels_instance_name_key unique (instance_name),
  constraint channels_tenant_id_id_key unique (tenant_id, id),
  constraint channels_store_fk foreign key (tenant_id, store_id) references stores (tenant_id, id),
  constraint channels_agent_fk foreign key (tenant_id, agent_id) references agents (tenant_id, id) on delete set null (agent_id)
);
create index channels_store_idx on channels (store_id);

create table conversations (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants (id),
  channel_id uuid not null,
  contact_phone text not null check (contact_phone ~ '^[0-9]{8,15}$'),
  contact_name text,
  status text not null default 'ai' check (status in ('ai', 'human', 'closed')),
  last_message_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  constraint conversations_channel_contact_key unique (channel_id, contact_phone),
  constraint conversations_tenant_id_id_key unique (tenant_id, id),
  constraint conversations_channel_fk foreign key (tenant_id, channel_id) references channels (tenant_id, id) on delete cascade
);
create index conversations_tenant_recent_idx on conversations (tenant_id, last_message_at desc);

create table messages (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants (id),
  conversation_id uuid not null,
  direction text not null check (direction in ('in', 'out')),
  sender text not null check (sender in ('contact', 'agent', 'staff')),
  body text not null check (char_length(body) <= 4000),
  provider_message_id text,
  created_at timestamptz not null default now(),
  constraint messages_conversation_fk foreign key (tenant_id, conversation_id) references conversations (tenant_id, id) on delete cascade
);
create index messages_conversation_idx on messages (conversation_id, created_at);
create unique index messages_provider_id_key on messages (conversation_id, provider_message_id) where provider_message_id is not null;

-- Custom (off-catalog) orders an agent collects; staff price and approve them, which creates a real order.
create table order_requests (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants (id),
  store_id uuid not null,
  conversation_id uuid,
  contact_phone text not null,
  contact_name text,
  items jsonb not null,
  notes text,
  status text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  order_id uuid,
  resolved_at timestamptz,
  created_at timestamptz not null default now(),
  constraint order_requests_tenant_id_id_key unique (tenant_id, id),
  constraint order_requests_store_fk foreign key (tenant_id, store_id) references stores (tenant_id, id),
  constraint order_requests_conversation_fk foreign key (tenant_id, conversation_id) references conversations (tenant_id, id) on delete set null (conversation_id),
  constraint order_requests_order_fk foreign key (tenant_id, order_id) references orders (tenant_id, id)
);
create index order_requests_status_idx on order_requests (tenant_id, status, created_at desc);

alter table agents enable row level security;
alter table agents force row level security;
alter table channels enable row level security;
alter table channels force row level security;
alter table conversations enable row level security;
alter table conversations force row level security;
alter table messages enable row level security;
alter table messages force row level security;
alter table order_requests enable row level security;
alter table order_requests force row level security;

create policy tenant_isolation on agents using (tenant_id = app_current_tenant()) with check (tenant_id = app_current_tenant());
create policy tenant_isolation on channels using (tenant_id = app_current_tenant()) with check (tenant_id = app_current_tenant());
create policy tenant_isolation on conversations using (tenant_id = app_current_tenant()) with check (tenant_id = app_current_tenant());
create policy tenant_isolation on messages using (tenant_id = app_current_tenant()) with check (tenant_id = app_current_tenant());
create policy tenant_isolation on order_requests using (tenant_id = app_current_tenant()) with check (tenant_id = app_current_tenant());

-- Evolution webhooks identify the channel only; the tenant is discovered from it.
create policy channels_system_read on channels for select using (app_is_system());

-- ======================================================================================================
-- 0008_billing.sql
-- ======================================================================================================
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

-- ======================================================================================================
-- 0009_store_settings.sql
-- ======================================================================================================
-- Store settings: public profile (used by storefronts), contact (shown publicly, and Reply-To of buyer e-mails)
-- and the extra browser origins allowed to call the public API for this store.

alter table stores
  add column description text check (description is null or char_length(description) <= 500),
  add column logo_url text check (logo_url is null or (char_length(logo_url) <= 500 and logo_url ~ '^https://')),
  add column primary_color text check (primary_color is null or primary_color ~ '^#[0-9a-fA-F]{6}$'),
  add column contact_email text check (contact_email is null or char_length(contact_email) <= 200),
  add column contact_phone text check (contact_phone is null or char_length(contact_phone) <= 30),
  add column allowed_origins text[] not null default '{}' check (cardinality(allowed_origins) <= 10);

-- Public order pages on a self-hosted frontend find the store through its allowed origin
create index stores_allowed_origins_idx on stores using gin (allowed_origins);

-- ======================================================================================================
-- 0010_order_shipping_address.sql
-- ======================================================================================================
-- Delivery address of an order (captured at checkout or set by staff). The recipient is often not the buyer.
alter table orders add column shipping_address jsonb
  check (shipping_address is null or jsonb_typeof(shipping_address) = 'object');

-- ======================================================================================================
-- 0011_order_item_position.sql
-- ======================================================================================================
-- Items keep the order they were entered in (ids are random, so ordering by id shuffled them).
alter table order_items add column position integer not null default 0;

-- ======================================================================================================
-- 0012_store_theme.sql
-- ======================================================================================================
-- A store's custom design: a validated theme (colors, fonts, layout presets, hero and section texts).
-- Parsed again on read, so an outdated or hand-edited value can never break a storefront.
alter table stores add column theme jsonb
  check (theme is null or (jsonb_typeof(theme) = 'object' and pg_column_size(theme) <= 8192));

-- ======================================================================================================
-- 0013_ai_jobs.sql
-- ======================================================================================================
-- Durable queue for AI agent turns (replaces the in-memory debounce queue).
--
-- A job is "answer this conversation". The inbound message and its job are written in the same transaction, so a
-- restart can never lose a pending turn. Repeated inbound messages push `run_after` forward (debounce) on the single
-- queued job of the conversation. Workers claim jobs with FOR UPDATE SKIP LOCKED.
--
-- status: queued   waiting for run_after (also the state of a job that failed and will be retried with backoff)
--         running  claimed by a worker (locked_by/locked_at; locked_at is refreshed while it runs)
--         done     finished
--         failed   an attempt failed and a newer queued job for the same conversation took over (nothing to retry)
--         dead     failed max_attempts times: staff were alerted, needs a person

create table ai_jobs (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants (id),
  conversation_id uuid not null,
  status text not null default 'queued' check (status in ('queued', 'running', 'done', 'failed', 'dead')),
  run_after timestamptz not null default now(),
  attempts integer not null default 0 check (attempts >= 0),
  max_attempts integer not null default 5 check (max_attempts between 1 and 50),
  locked_by text check (locked_by is null or char_length(locked_by) <= 100),
  locked_at timestamptz,
  last_error text check (last_error is null or char_length(last_error) <= 1000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint ai_jobs_conversation_fk foreign key (tenant_id, conversation_id)
    references conversations (tenant_id, id) on delete cascade,
  constraint ai_jobs_lock_check check ((status = 'running') = (locked_by is not null and locked_at is not null))
);

-- At most one waiting job per conversation: a new message updates it instead of adding another
create unique index ai_jobs_one_queued_per_conversation on ai_jobs (conversation_id) where status = 'queued';
create index ai_jobs_claim_idx on ai_jobs (run_after) where status = 'queued';
create index ai_jobs_running_conversation_idx on ai_jobs (conversation_id) where status = 'running';
create index ai_jobs_stale_idx on ai_jobs (locked_at) where status = 'running';
create index ai_jobs_cleanup_idx on ai_jobs (updated_at) where status in ('done', 'failed', 'dead');

alter table ai_jobs enable row level security;
alter table ai_jobs force row level security;

create policy tenant_isolation on ai_jobs
  using (tenant_id = app_current_tenant())
  with check (tenant_id = app_current_tenant());

-- The worker claims work across tenants (and the metrics read queue depth) before any tenant is known
create policy ai_jobs_system on ai_jobs for all
  using (app_is_system())
  with check (app_is_system());

-- ======================================================================================================
-- 0014_migrations_readable.sql
-- ======================================================================================================
-- Lets the runtime role read which migrations were applied, so GET /health/ready and `pnpm doctor` can verify that the
-- schema matches the code. Read-only, names only: no data lives in this table.
grant usage on schema migrations to platform_app;
grant select on migrations.applied to platform_app;

-- ======================================================================================================
-- 0015_notification_ledger.sql
-- ======================================================================================================
-- Ledger of notifications already sent (or deliberately skipped), so a notification is produced once per subject and
-- event even when the triggering request is retried or two instances race.
--
-- kind     what the notification is about ('shipment_status')
-- subject  the row it is about (the shipment id)
-- event    shipped | delivered | problem (a status that maps to the same event, e.g. posted and in_transit, counts once)
-- outcome  pending  claimed, about to be sent (stays pending if the process died: at-most-once delivery)
--          sent | failed (every provider refused) | skipped_opt_out (the store disabled buyer e-mails)
--          skipped_no_email (the order has no buyer e-mail)

create table notification_ledger (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants (id),
  kind text not null check (kind in ('shipment_status')),
  subject_id uuid not null,
  event text not null check (event in ('shipped', 'delivered', 'problem')),
  outcome text not null default 'pending' check (outcome in ('pending', 'sent', 'failed', 'skipped_opt_out', 'skipped_no_email')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint notification_ledger_once unique (tenant_id, kind, subject_id, event)
);

alter table notification_ledger enable row level security;
alter table notification_ledger force row level security;

create policy tenant_isolation on notification_ledger
  using (tenant_id = app_current_tenant())
  with check (tenant_id = app_current_tenant());

-- ======================================================================================================
-- 0016_store_buyer_notifications.sql
-- ======================================================================================================
-- Per-store switch for the e-mails sent to buyers when a shipment is shipped, delivered or has a problem.
alter table stores add column notify_buyers_on_shipment boolean not null default true;

-- Logos may now live in the platform's own storage, which is plain http in local development (the application still
-- requires https for everything that is not our own storage URL).
alter table stores drop constraint stores_logo_url_check;
alter table stores add constraint stores_logo_url_check
  check (logo_url is null or (char_length(logo_url) <= 500 and logo_url ~ '^https?://'));

-- ======================================================================================================
-- 0017_products_system_read.sql
-- ======================================================================================================
-- Maintenance jobs (storage sweep) read the image URLs of every tenant's products in the system scope.
create policy products_system_read on products for select using (app_is_system());

-- ======================================================================================================
-- 0018_carriers.sql
-- ======================================================================================================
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

-- ======================================================================================================
-- 0019_refunds.sql
-- ======================================================================================================
-- Refunds of paid orders (Pagar.me, with the tenant's own key, or recorded by hand when money was returned elsewhere).
--
-- orders.refunded_cents   what has been returned to the buyer (succeeded refunds only), never above the order total
-- refunds.status          pending   reserved (counts against the refundable amount) and either being sent to the
--                                   gateway or waiting for the gateway to confirm (webhook)
--                         succeeded money returned; refunded_cents was increased in the same transaction
--                         failed    the gateway refused; frees the reserved amount
-- refunds.source          gateway   requested through the API and sent to the payment gateway
--                         manual    the operator returned the money outside the gateway (boleto, bank transfer...)
--                         external  seen at the gateway (webhook) but not requested through this API
-- refunds.idempotency_key the caller's Idempotency-Key: one refund per (order, key), replays return it

alter table stores add column notify_buyers_on_refund boolean not null default true;

alter table orders add column refunded_cents bigint not null default 0 check (refunded_cents >= 0);
alter table orders add constraint orders_refunded_within_total check (refunded_cents <= total_cents);

alter table payments drop constraint payments_status_check;
alter table payments add constraint payments_status_check
  check (status in ('pending', 'paid', 'failed', 'canceled', 'refunded', 'partially_refunded'));

alter table notification_ledger drop constraint notification_ledger_kind_check;
alter table notification_ledger drop constraint notification_ledger_event_check;
alter table notification_ledger add constraint notification_ledger_kind_check check (kind in ('shipment_status', 'refund'));
alter table notification_ledger add constraint notification_ledger_event_check
  check (event in ('shipped', 'delivered', 'problem', 'refund_succeeded'));

create table refunds (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants (id),
  order_id uuid not null,
  charge_ref text check (charge_ref is null or char_length(charge_ref) <= 200),
  amount_cents bigint not null check (amount_cents > 0),
  reason text not null check (reason in ('customer_request', 'duplicate', 'fraud', 'out_of_stock', 'other')),
  note text check (note is null or char_length(note) <= 500),
  status text not null check (status in ('pending', 'succeeded', 'failed')),
  source text not null default 'gateway' check (source in ('gateway', 'manual', 'external')),
  gateway_ref text check (gateway_ref is null or char_length(gateway_ref) <= 200),
  failure_code text check (failure_code is null or char_length(failure_code) <= 100),
  failure_message text check (failure_message is null or char_length(failure_message) <= 300),
  idempotency_key text not null check (char_length(idempotency_key) between 8 and 128),
  requested_by uuid references users (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint refunds_tenant_id_id_key unique (tenant_id, id),
  constraint refunds_order_fk foreign key (tenant_id, order_id) references orders (tenant_id, id),
  constraint refunds_idempotency_key unique (order_id, idempotency_key)
);
create index refunds_order_idx on refunds (order_id, created_at);

alter table refunds enable row level security;
alter table refunds force row level security;
create policy tenant_isolation on refunds
  using (tenant_id = app_current_tenant())
  with check (tenant_id = app_current_tenant());

-- ======================================================================================================
-- 0020_audit_logs.sql
-- ======================================================================================================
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

-- ======================================================================================================
-- 0021_platform_admin.sql
-- ======================================================================================================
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

-- ======================================================================================================
-- 0022_mcp_ai_access.sql
-- ======================================================================================================
-- Authenticated MCP server (AI clients such as Claude, Cursor or VS Code acting for a company).
--
-- * tenants.ai_access_enabled: opt-in per company, default OFF. Only the owner can turn it on (enforced by the API with
--   the `ai_access:manage` permission); while it is off every MCP tool except whoami / list_tenants refuses to run.
--   The runtime role may update only these two columns, in addition to the four suspension columns of 0021; the
--   existing tenant policy (id = app_current_tenant()) still limits the update to the current tenant.
-- * audit_logs.actor_type accepts `mcp`: actions taken by an AI client on behalf of a signed-in user.

alter table tenants add column ai_access_enabled boolean not null default false;
alter table tenants add column ai_access_updated_at timestamptz;

grant update (ai_access_enabled, ai_access_updated_at) on tenants to platform_app;

alter table audit_logs drop constraint audit_logs_actor_type_check;
alter table audit_logs add constraint audit_logs_actor_type_check
  check (actor_type in ('user', 'platform_admin', 'system', 'webhook', 'mcp'));

-- ======================================================================================================
-- 0023_vercel_domains.sql
-- ======================================================================================================
-- Custom domains now live on the Vercel project that hosts the storefront (Cloudflare for SaaS and the manual CNAME
-- check are gone), so the provider changes to `vercel` (or `development` when no Vercel project is configured, never
-- in production). `dns_records` keeps its column but now holds the instructions the tenant must follow:
-- [{ "type": "CNAME" | "A" | "TXT", "host": "...", "value": "...", "purpose": "..." }]. No new table, so no new RLS.

alter table store_domains drop constraint store_domains_provider_check;

-- Existing domains were never attached to the Vercel project: they go back to `pending` (the public side stops
-- resolving them) with no stale instructions, and the tenant's next "verify" attaches them and shows the new DNS records.
-- The table has FORCE ROW LEVEL SECURITY and a migration has no tenant scope, so it is relaxed for this statement only.
alter table store_domains no force row level security;
update store_domains
set provider = 'vercel',
    status = 'pending',
    provider_id = null,
    dns_records = '[]'::jsonb,
    verified_at = null,
    last_error = 'Domains are now hosted on Vercel: press verify to attach this domain and get the DNS records to set',
    updated_at = now()
where provider in ('manual', 'cloudflare');
alter table store_domains force row level security;

alter table store_domains add constraint store_domains_provider_check check (provider in ('vercel', 'development'));

-- ======================================================================================================
-- 0024_store_test_mode.sql
-- ======================================================================================================
-- Store "test mode": a store whose Pagar.me credentials are a sandbox key (sk_test_...) places TEST orders.
-- No new table, so no new RLS: both columns live on tables that already have tenant isolation (payment_credentials also
-- keeps its system read policy for webhooks and the public store profile).

-- Derived from the key's shape when credentials are saved (never by decrypting in a migration): existing rows stay 'live'
-- until `pnpm run credentials:backfill-mode` has looked at them.
alter table payment_credentials
  add column mode text not null default 'live' check (mode in ('test', 'live'));

-- Set when the order is placed from the store's CURRENT mode and never changed afterwards (history is not rewritten when a
-- tenant switches keys). Existing orders are live.
alter table orders
  add column is_test boolean not null default false;

-- Every revenue / fee-base / GMV reader now filters `not is_test`, so the paid-at index only needs live orders (smaller, and
-- the planner can use it because those queries repeat the predicate). It replaces the one from 0008, which had the same
-- columns for all orders.
drop index orders_tenant_paid_idx;
create index orders_tenant_paid_live_idx on orders (tenant_id, paid_at) where paid_at is not null and not is_test;

-- Test orders are few: a tiny index serves the "only test" filter and the per-tenant counts.
create index orders_tenant_test_idx on orders (tenant_id, created_at desc) where is_test;

-- ======================================================================================================
-- 0025_billing_plans.sql
-- ======================================================================================================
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

-- ======================================================================================================
-- 0026_plan_usage_limits.sql
-- ======================================================================================================
-- Plan limits for WhatsApp numbers, AI agents, AI replies and AI design runs (besides stores and members).
--
-- * billing_plans.limits now always carries six keys, each a number or null (null = unlimited):
--     stores, members, channels, agents            counted live (rows that exist)
--     aiRepliesPerMonth, designRunsPerMonth        counted per calendar month (America/Sao_Paulo, UTC-3)
--   Existing plans keep their stores/members and become unlimited in the new dimensions, so nothing changes for them
--   until the platform admin sets the limits.
-- * design_runs: one row per successful AI design generation, to count them per month (the AI replies are counted from
--   `messages`: direction 'out' by the 'agent'). Tenant RLS like every other tenant table.

select set_config('app.system', 'on', true);

alter table billing_plans drop constraint billing_plans_limits_shape;

update billing_plans
set limits = limits || '{"channels": null, "agents": null, "aiRepliesPerMonth": null, "designRunsPerMonth": null}'::jsonb;

alter table billing_plans alter column limits
  set default '{"stores": null, "members": null, "channels": null, "agents": null, "aiRepliesPerMonth": null, "designRunsPerMonth": null}'::jsonb;

alter table billing_plans add constraint billing_plans_limits_shape check (
  jsonb_typeof(limits) = 'object'
  and limits ?& array['stores', 'members', 'channels', 'agents', 'aiRepliesPerMonth', 'designRunsPerMonth']
  and (limits - 'stores' - 'members' - 'channels' - 'agents' - 'aiRepliesPerMonth' - 'designRunsPerMonth') = '{}'::jsonb
  and jsonb_typeof(limits -> 'stores') in ('number', 'null')
  and jsonb_typeof(limits -> 'members') in ('number', 'null')
  and jsonb_typeof(limits -> 'channels') in ('number', 'null')
  and jsonb_typeof(limits -> 'agents') in ('number', 'null')
  and jsonb_typeof(limits -> 'aiRepliesPerMonth') in ('number', 'null')
  and jsonb_typeof(limits -> 'designRunsPerMonth') in ('number', 'null')
);

select set_config('app.system', 'off', true);

create table design_runs (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants (id),
  store_id uuid not null,
  created_at timestamptz not null default now(),
  constraint design_runs_store_fk foreign key (tenant_id, store_id) references stores (tenant_id, id) on delete cascade
);
create index design_runs_tenant_created_idx on design_runs (tenant_id, created_at);

alter table design_runs enable row level security;
alter table design_runs force row level security;
create policy tenant_isolation on design_runs using (tenant_id = app_current_tenant()) with check (tenant_id = app_current_tenant());

-- Monthly AI reply count: only the agent's outgoing messages of a tenant, by date
create index messages_agent_replies_idx on messages (tenant_id, created_at) where direction = 'out' and sender = 'agent';

-- ======================================================================================================
-- 0027_channel_instance_token.sql
-- ======================================================================================================
-- A shared Evolution behind a gatekeeper (EVOLUTION_INSTANCE_PREFIX) hands every instance its own token when it is
-- created; it is the only credential that can read the instance's state and send messages. Sealed by the secret vault
-- (purpose `evolution-instance-token:<channelId>`); null for channels on an Evolution that uses its global key.
alter table channels add column if not exists instance_token_ciphertext text;
