-- Order reviews: after an order is delivered the buyer rates it (1 to 5 stars and an optional comment), once per order.
-- The store can ask for it by e-mail and WhatsApp (a request a day after delivery and a reminder a few days later);
-- both are opt-in per store like the other buyer notices, and recorded once per order in the notification ledger.

create table order_reviews (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants (id),
  store_id uuid not null,
  order_id uuid not null,
  rating smallint not null check (rating between 1 and 5),
  comment text check (comment is null or char_length(comment) <= 1000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint order_reviews_order_key unique (order_id),
  constraint order_reviews_order_fk foreign key (tenant_id, order_id) references orders (tenant_id, id),
  constraint order_reviews_store_fk foreign key (tenant_id, store_id) references stores (tenant_id, id)
);

create index order_reviews_store_idx on order_reviews (tenant_id, store_id, created_at desc);

alter table order_reviews enable row level security;
alter table order_reviews force row level security;

create policy tenant_isolation on order_reviews
  using (tenant_id = app_current_tenant())
  with check (tenant_id = app_current_tenant());

-- The review job looks for delivered orders that were not rated yet across tenants, in the system scope (read only)
create policy order_reviews_system_read on order_reviews for select using (app_is_system());

alter table stores
  add column notify_buyers_review_email boolean not null default true,
  add column notify_buyers_review_whatsapp boolean not null default false;

alter table notification_ledger drop constraint notification_ledger_kind_check;
alter table notification_ledger drop constraint notification_ledger_event_check;
alter table notification_ledger drop constraint notification_ledger_outcome_check;

alter table notification_ledger add constraint notification_ledger_kind_check
  check (kind in ('shipment_status', 'refund', 'shipment_status_whatsapp', 'refund_whatsapp', 'payment_reminder_whatsapp', 'review_request', 'review_request_whatsapp'));
alter table notification_ledger add constraint notification_ledger_event_check
  check (event in ('shipped', 'delivered', 'problem', 'refund_succeeded', 'reminder_1', 'reminder_2', 'review_request', 'review_reminder'));
alter table notification_ledger add constraint notification_ledger_outcome_check
  check (outcome in ('pending', 'sent', 'failed', 'skipped_opt_out', 'skipped_no_email', 'skipped_no_phone', 'skipped_no_channel', 'skipped_expired', 'skipped_paid', 'skipped_no_link', 'skipped_reviewed'));
