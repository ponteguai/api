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
