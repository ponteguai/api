-- Per-store switch for the e-mails sent to buyers when a shipment is shipped, delivered or has a problem.
alter table stores add column notify_buyers_on_shipment boolean not null default true;

-- Logos may now live in the platform's own storage, which is plain http in local development (the application still
-- requires https for everything that is not our own storage URL).
alter table stores drop constraint stores_logo_url_check;
alter table stores add constraint stores_logo_url_check
  check (logo_url is null or (char_length(logo_url) <= 500 and logo_url ~ '^https?://'));
