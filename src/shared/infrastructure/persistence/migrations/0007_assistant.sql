-- WhatsApp channels (Evolution API), AI agents, conversations and the order requests agents raise for staff approval.

create table agents (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants (id),
  name text not null check (char_length(name) between 1 and 100),
  system_prompt text not null default '' check (char_length(system_prompt) <= 8000),
  model text check (model is null or char_length(model) <= 100),
  temperature numeric(3, 2) not null default 0.3 check (temperature between 0 and 1),
  enabled_tools jsonb not null default '[]'::jsonb,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint agents_tenant_id_id_key unique (tenant_id, id)
);

create table channels (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants (id),
  store_id uuid not null,
  name text not null check (char_length(name) between 1 and 100),
  provider text not null check (provider in ('evolution')),
  integration text not null check (integration in ('baileys', 'cloud')),
  instance_name text not null,
  status text not null default 'created' check (status in ('created', 'connecting', 'connected', 'disconnected')),
  phone_number text,
  webhook_secret_hash text not null,
  agent_id uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint channels_instance_name_key unique (instance_name),
  constraint channels_tenant_id_id_key unique (tenant_id, id),
  constraint channels_store_fk foreign key (tenant_id, store_id) references stores (tenant_id, id),
  constraint channels_agent_fk foreign key (tenant_id, agent_id) references agents (tenant_id, id) on delete set null (agent_id)
);
create index channels_store_idx on channels (store_id);

create table conversations (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants (id),
  channel_id uuid not null,
  contact_phone text not null check (contact_phone ~ '^[0-9]{8,15}$'),
  contact_name text,
  status text not null default 'ai' check (status in ('ai', 'human', 'closed')),
  last_message_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  constraint conversations_channel_contact_key unique (channel_id, contact_phone),
  constraint conversations_tenant_id_id_key unique (tenant_id, id),
  constraint conversations_channel_fk foreign key (tenant_id, channel_id) references channels (tenant_id, id) on delete cascade
);
create index conversations_tenant_recent_idx on conversations (tenant_id, last_message_at desc);

create table messages (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants (id),
  conversation_id uuid not null,
  direction text not null check (direction in ('in', 'out')),
  sender text not null check (sender in ('contact', 'agent', 'staff')),
  body text not null check (char_length(body) <= 4000),
  provider_message_id text,
  created_at timestamptz not null default now(),
  constraint messages_conversation_fk foreign key (tenant_id, conversation_id) references conversations (tenant_id, id) on delete cascade
);
create index messages_conversation_idx on messages (conversation_id, created_at);
create unique index messages_provider_id_key on messages (conversation_id, provider_message_id) where provider_message_id is not null;

-- Custom (off-catalog) orders an agent collects; staff price and approve them, which creates a real order.
create table order_requests (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants (id),
  store_id uuid not null,
  conversation_id uuid,
  contact_phone text not null,
  contact_name text,
  items jsonb not null,
  notes text,
  status text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  order_id uuid,
  resolved_at timestamptz,
  created_at timestamptz not null default now(),
  constraint order_requests_tenant_id_id_key unique (tenant_id, id),
  constraint order_requests_store_fk foreign key (tenant_id, store_id) references stores (tenant_id, id),
  constraint order_requests_conversation_fk foreign key (tenant_id, conversation_id) references conversations (tenant_id, id) on delete set null (conversation_id),
  constraint order_requests_order_fk foreign key (tenant_id, order_id) references orders (tenant_id, id)
);
create index order_requests_status_idx on order_requests (tenant_id, status, created_at desc);

alter table agents enable row level security;
alter table agents force row level security;
alter table channels enable row level security;
alter table channels force row level security;
alter table conversations enable row level security;
alter table conversations force row level security;
alter table messages enable row level security;
alter table messages force row level security;
alter table order_requests enable row level security;
alter table order_requests force row level security;

create policy tenant_isolation on agents using (tenant_id = app_current_tenant()) with check (tenant_id = app_current_tenant());
create policy tenant_isolation on channels using (tenant_id = app_current_tenant()) with check (tenant_id = app_current_tenant());
create policy tenant_isolation on conversations using (tenant_id = app_current_tenant()) with check (tenant_id = app_current_tenant());
create policy tenant_isolation on messages using (tenant_id = app_current_tenant()) with check (tenant_id = app_current_tenant());
create policy tenant_isolation on order_requests using (tenant_id = app_current_tenant()) with check (tenant_id = app_current_tenant());

-- Evolution webhooks identify the channel only; the tenant is discovered from it.
create policy channels_system_read on channels for select using (app_is_system());
