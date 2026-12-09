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
