-- Identity: users (synced from Clerk), tenant memberships with roles, and invitations.

create function app_current_user() returns uuid
  language sql stable
  as $$ select nullif(current_setting('app.user_id', true), '')::uuid $$;

-- Privileged scope for flows that legitimately cross tenants (identity sync, invitation lookup by token).
create function app_is_system() returns boolean
  language sql stable
  as $$ select coalesce(current_setting('app.system', true), '') = 'on' $$;

grant execute on function app_current_user() to platform_app;
grant execute on function app_is_system() to platform_app;

create table users (
  id uuid primary key default gen_random_uuid(),
  clerk_user_id text not null,
  email text check (email is null or email = lower(email)),
  email_verified boolean not null default false,
  name text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  constraint users_clerk_user_id_key unique (clerk_user_id)
);

create table memberships (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants (id),
  user_id uuid not null references users (id),
  role text not null check (role in ('owner', 'admin', 'operator', 'support')),
  created_at timestamptz not null default now(),
  constraint memberships_tenant_user_key unique (tenant_id, user_id),
  constraint memberships_tenant_id_id_key unique (tenant_id, id)
);
create index memberships_user_idx on memberships (user_id);

create table invitations (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants (id),
  email text not null check (email = lower(email)),
  role text not null check (role in ('admin', 'operator', 'support')),
  token_hash text not null,
  invited_by uuid not null references users (id),
  expires_at timestamptz not null,
  accepted_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default now(),
  constraint invitations_token_hash_key unique (token_hash),
  constraint invitations_tenant_id_id_key unique (tenant_id, id)
);
create unique index invitations_pending_email_key
  on invitations (tenant_id, email)
  where accepted_at is null and revoked_at is null;

alter table users enable row level security;
alter table users force row level security;
alter table memberships enable row level security;
alter table memberships force row level security;
alter table invitations enable row level security;
alter table invitations force row level security;

-- A user sees themself and the users that share the current tenant.
create policy users_select on users for select
  using (
    id = app_current_user()
    or app_is_system()
    or exists (select 1 from memberships m where m.user_id = users.id and m.tenant_id = app_current_tenant())
  );
create policy users_system_write on users for all
  using (app_is_system())
  with check (app_is_system());

create policy tenant_isolation on memberships
  using (tenant_id = app_current_tenant())
  with check (tenant_id = app_current_tenant());
-- Lets a user list their own memberships across tenants (tenant switcher, access checks).
create policy memberships_own_select on memberships for select
  using (user_id = app_current_user());
-- Needed when a Clerk user is deleted (memberships are removed across tenants).
create policy memberships_system on memberships for all
  using (app_is_system())
  with check (app_is_system());

create policy tenant_isolation on invitations
  using (tenant_id = app_current_tenant())
  with check (tenant_id = app_current_tenant());
create policy invitations_system on invitations for all
  using (app_is_system())
  with check (app_is_system());

-- Members can read the tenants they belong to without a tenant context.
create policy tenants_member_select on tenants for select
  using (exists (select 1 from memberships m where m.tenant_id = tenants.id and m.user_id = app_current_user()));
