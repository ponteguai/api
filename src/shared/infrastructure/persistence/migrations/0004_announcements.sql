-- Announcements: service notices (maintenance, new prices) that platform admins e-mail to the owners (and optionally the
-- admins) of the companies. Additive: older API versions ignore both tables.
-- * PLATFORM-level tables, written and read only in the system scope (the admin API and the background dispatcher):
--   no tenant can see them, not even the deliveries addressed to its own members.
-- * One delivery row per (announcement, e-mail): a send is resumable after a restart and never e-mails an address twice.
-- * Nothing is ever deleted (DELETE/TRUNCATE revoked): the rows are the record of what was sent to whom.

create table announcements (
  id uuid primary key default gen_random_uuid(),
  subject text not null check (char_length(subject) between 3 and 150),
  body text not null check (char_length(body) between 1 and 20000),
  audience text not null check (audience in ('all_active', 'plan', 'tenants')),
  plan_keys text[] not null default '{}' check (cardinality(plan_keys) <= 20),
  tenant_ids uuid[] not null default '{}' check (cardinality(tenant_ids) <= 500),
  recipient_roles text not null default 'owners' check (recipient_roles in ('owners', 'owners_admins')),
  include_suspended boolean not null default false,
  status text not null default 'draft' check (status in ('draft', 'sending', 'sent', 'failed')),
  created_by text not null check (char_length(created_by) <= 100),
  send_requested_by text check (send_requested_by is null or char_length(send_requested_by) <= 100),
  send_requested_at timestamptz,
  sent_at timestamptz,
  recipients_count integer not null default 0 check (recipients_count >= 0),
  sent_count integer not null default 0 check (sent_count >= 0),
  failed_count integer not null default 0 check (failed_count >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint announcements_audience_shape check (
    (audience = 'all_active' and cardinality(plan_keys) = 0 and cardinality(tenant_ids) = 0 and not include_suspended)
    or (audience = 'plan' and cardinality(plan_keys) > 0 and cardinality(tenant_ids) = 0)
    or (audience = 'tenants' and cardinality(tenant_ids) > 0 and cardinality(plan_keys) = 0)
  ),
  constraint announcements_sending_requested check (status = 'draft' or send_requested_at is not null),
  constraint announcements_sent_at check ((status in ('sent', 'failed')) = (sent_at is not null))
);
create index announcements_created_idx on announcements (created_at desc, id);
create index announcements_sending_idx on announcements (id) where status = 'sending';

create table announcement_deliveries (
  id uuid primary key default gen_random_uuid(),
  announcement_id uuid not null references announcements (id),
  tenant_id uuid not null references tenants (id),
  user_id uuid references users (id) on delete set null,
  email text not null check (char_length(email) between 3 and 320 and email = lower(email)),
  status text not null default 'pending' check (status in ('pending', 'sent', 'failed')),
  attempts integer not null default 0 check (attempts between 0 and 20),
  -- A claimed delivery is not picked again before this; a crashed sender's claim simply expires
  locked_until timestamptz,
  error text check (error is null or char_length(error) <= 500),
  sent_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint announcement_deliveries_once unique (announcement_id, email),
  constraint announcement_deliveries_sent_at check ((status = 'sent') = (sent_at is not null))
);
create index announcement_deliveries_pending_idx on announcement_deliveries (announcement_id, created_at) where status = 'pending';
create index announcement_deliveries_status_idx on announcement_deliveries (announcement_id, status);

alter table announcements enable row level security;
alter table announcements force row level security;
alter table announcement_deliveries enable row level security;
alter table announcement_deliveries force row level security;

create policy announcements_system on announcements for all
  using (app_is_system())
  with check (app_is_system());
create policy announcement_deliveries_system on announcement_deliveries for all
  using (app_is_system())
  with check (app_is_system());

grant select, insert, update on announcements, announcement_deliveries to platform_app;
revoke delete, truncate on announcements from platform_app;
revoke delete, truncate on announcement_deliveries from platform_app;
