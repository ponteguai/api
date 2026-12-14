-- Closing the loop on WhatsApp sales.
--
-- * orders.conversation_id / source: where an order came from (a storefront checkout, the WhatsApp agent, a quote approved from
--   a custom request, staff). The conversation link is what lets the analytics attribute an order to an agent; it is cleared
--   (not the order) when the conversation is deleted, e.g. by an LGPD erasure.
-- * stores.notify_buyers_whatsapp_on_unpaid: remind the buyer on WhatsApp about an unpaid order (off until the owner opts in).
-- * stores.handoff_alert_phone: a staff number that gets a WhatsApp message when the agent hands a conversation over.
-- * notification_ledger: the payment reminders are recorded once per order and reminder, like the other notices, with the
--   outcomes `skipped_expired` (the payment link expired) and `skipped_paid` (the order was paid in the meantime).

alter table orders
  add column conversation_id uuid,
  add column source text check (source is null or source in ('storefront', 'agent', 'quote', 'manual'));

alter table orders
  add constraint orders_conversation_fk foreign key (tenant_id, conversation_id)
    references conversations (tenant_id, id) on delete set null (conversation_id);

create index orders_conversation_idx on orders (conversation_id) where conversation_id is not null;

alter table stores
  add column notify_buyers_whatsapp_on_unpaid boolean not null default false,
  add column handoff_alert_phone text check (handoff_alert_phone is null or char_length(handoff_alert_phone) <= 30);

alter table notification_ledger drop constraint notification_ledger_kind_check;
alter table notification_ledger drop constraint notification_ledger_outcome_check;

alter table notification_ledger add constraint notification_ledger_kind_check
  check (kind in ('shipment_status', 'refund', 'shipment_status_whatsapp', 'refund_whatsapp', 'payment_reminder_whatsapp'));
alter table notification_ledger add constraint notification_ledger_outcome_check
  check (outcome in ('pending', 'sent', 'failed', 'skipped_opt_out', 'skipped_no_email', 'skipped_no_phone', 'skipped_no_channel', 'skipped_expired', 'skipped_paid'));
