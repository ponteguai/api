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
