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
