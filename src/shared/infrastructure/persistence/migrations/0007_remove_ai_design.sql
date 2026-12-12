-- The AI design generation is gone (store owners now hand a prompt to their own AI tool, which builds the frontend through the
-- public MCP server): its plan limit and its usage table are removed.
--
-- * billing_plans.limits carries five keys now (stores, members, channels, agents, aiRepliesPerMonth), each a number or null.
-- * design_runs (one row per generated design, counted per month) is dropped; nothing else references it.

select set_config('app.system', 'on', true);

alter table billing_plans drop constraint billing_plans_limits_shape;

update billing_plans set limits = limits - 'designRunsPerMonth';

alter table billing_plans alter column limits
  set default '{"stores": null, "members": null, "channels": null, "agents": null, "aiRepliesPerMonth": null}'::jsonb;

alter table billing_plans add constraint billing_plans_limits_shape check (
  jsonb_typeof(limits) = 'object'
  and limits ?& array['stores', 'members', 'channels', 'agents', 'aiRepliesPerMonth']
  and (limits - 'stores' - 'members' - 'channels' - 'agents' - 'aiRepliesPerMonth') = '{}'::jsonb
  and jsonb_typeof(limits -> 'stores') in ('number', 'null')
  and jsonb_typeof(limits -> 'members') in ('number', 'null')
  and jsonb_typeof(limits -> 'channels') in ('number', 'null')
  and jsonb_typeof(limits -> 'agents') in ('number', 'null')
  and jsonb_typeof(limits -> 'aiRepliesPerMonth') in ('number', 'null')
);

select set_config('app.system', 'off', true);

drop table design_runs;
