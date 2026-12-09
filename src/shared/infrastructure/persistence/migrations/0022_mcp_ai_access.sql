-- Authenticated MCP server (AI clients such as Claude, Cursor or VS Code acting for a company).
--
-- * tenants.ai_access_enabled: opt-in per company, default OFF. Only the owner can turn it on (enforced by the API with
--   the `ai_access:manage` permission); while it is off every MCP tool except whoami / list_tenants refuses to run.
--   The runtime role may update only these two columns, in addition to the four suspension columns of 0021; the
--   existing tenant policy (id = app_current_tenant()) still limits the update to the current tenant.
-- * audit_logs.actor_type accepts `mcp`: actions taken by an AI client on behalf of a signed-in user.

alter table tenants add column ai_access_enabled boolean not null default false;
alter table tenants add column ai_access_updated_at timestamptz;

grant update (ai_access_enabled, ai_access_updated_at) on tenants to platform_app;

alter table audit_logs drop constraint audit_logs_actor_type_check;
alter table audit_logs add constraint audit_logs_actor_type_check
  check (actor_type in ('user', 'platform_admin', 'system', 'webhook', 'mcp'));
