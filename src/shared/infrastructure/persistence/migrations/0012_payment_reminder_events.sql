-- Payment reminders on WhatsApp are recorded in the notification ledger once per order and reminder: the ledger's `event`
-- check (which 0011 left as it was) learns `reminder_1` and `reminder_2`.

alter table notification_ledger drop constraint notification_ledger_event_check;
alter table notification_ledger add constraint notification_ledger_event_check
  check (event in ('shipped', 'delivered', 'problem', 'refund_succeeded', 'reminder_1', 'reminder_2'));
