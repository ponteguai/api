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
