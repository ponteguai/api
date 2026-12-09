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
