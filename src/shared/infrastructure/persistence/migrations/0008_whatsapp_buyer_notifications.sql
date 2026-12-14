-- WhatsApp notifications to buyers, per store (off until the owner opts in), next to the e-mail ones.
--
-- * stores: three switches, for the order being received, a shipment changing status and a refund.
-- * notification_ledger: the shipment and refund WhatsApp messages are recorded once per subject and event like the
--   e-mails, under their own kinds so an e-mail and a WhatsApp message never claim each other, with the outcomes
--   `skipped_no_phone` (the buyer has no usable phone) and `skipped_no_channel` (the store has no connected channel).
--   The order-received message is sent once, when the order is created, and needs no ledger entry.

alter table stores
  add column notify_buyers_whatsapp_on_order boolean not null default false,
  add column notify_buyers_whatsapp_on_shipment boolean not null default false,
  add column notify_buyers_whatsapp_on_refund boolean not null default false;

alter table notification_ledger drop constraint notification_ledger_kind_check;
alter table notification_ledger drop constraint notification_ledger_outcome_check;

alter table notification_ledger add constraint notification_ledger_kind_check
  check (kind in ('shipment_status', 'refund', 'shipment_status_whatsapp', 'refund_whatsapp'));
alter table notification_ledger add constraint notification_ledger_outcome_check
  check (outcome in ('pending', 'sent', 'failed', 'skipped_opt_out', 'skipped_no_email', 'skipped_no_phone', 'skipped_no_channel'));
