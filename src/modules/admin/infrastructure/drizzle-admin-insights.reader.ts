import { Inject, Injectable } from '@nestjs/common';
import { sql, type SQL } from 'drizzle-orm';
import { TenantDatabase } from '../../../shared/infrastructure/persistence/tenant-database';
import type { AdminChannelActivity, AdminChannelBase, AdminInsightsReader, AdminUsageTenant } from '../application/admin-insights';
import type { ChannelStatus, UsageMonth } from '../domain/insights';

type Row = Record<string, unknown>;

const num = (value: unknown): number => {
  const parsed = Number(value ?? 0);
  if (!Number.isSafeInteger(parsed)) throw new Error('aggregate overflows the safe integer range');
  return parsed;
};
const date = (value: unknown): Date | null => (value === null || value === undefined ? null : new Date(value as string | number | Date));
const text = (value: unknown): string | null => (typeof value === 'string' ? value : null);

/** The scope (system or one tenant) is opened by the use case; see the port for which method runs where. */
@Injectable()
export class DrizzleAdminInsightsReader implements AdminInsightsReader {
  constructor(@Inject(TenantDatabase) private readonly db: TenantDatabase) {}

  private async rows(query: SQL): Promise<Row[]> {
    return (await this.db.tx.execute(query)).rows;
  }

  async listChannels(filter: { status?: ChannelStatus; q?: string }): Promise<AdminChannelBase[]> {
    const like = filter.q ? `%${filter.q.replace(/[\\%_]/g, (char) => `\\${char}`)}%` : null;
    const rows = await this.rows(sql`
      select c.id, c.tenant_id, tn.name as tenant_name, c.store_id, st.name as store_name, st.slug as store_slug,
             c.name, c.integration, c.status, c.phone_number, c.created_at
      from channels c join tenants tn on tn.id = c.tenant_id join stores st on st.id = c.store_id
      where ${filter.status ? sql`c.status = ${filter.status}` : sql`true`}
        and ${like
          ? sql`(tn.name ilike ${like} escape '\\' or st.name ilike ${like} escape '\\' or st.slug ilike ${like} escape '\\' or c.name ilike ${like} escape '\\' or tn.id::text = ${filter.q ?? ''})`
          : sql`true`}
      order by tn.name, c.name, c.id`);
    return rows.map((row) => ({
      id: String(row.id),
      tenant: { id: String(row.tenant_id), name: String(row.tenant_name) },
      store: { id: String(row.store_id), name: String(row.store_name), slug: String(row.store_slug) },
      name: String(row.name),
      integration: String(row.integration),
      status: String(row.status),
      phoneNumber: text(row.phone_number),
      createdAt: date(row.created_at)!,
    }));
  }

  async channelActivity(window: { since: Date; staleBefore: Date }): Promise<AdminChannelActivity[]> {
    // Only timestamps and counts leave this query: never message bodies or contact numbers
    const rows = await this.rows(sql`
      with conv as (
        select cv.channel_id, cv.status,
          (select m.created_at from messages m where m.conversation_id = cv.id and m.direction = 'in' order by m.created_at desc limit 1) as last_in,
          (select m.created_at from messages m where m.conversation_id = cv.id and m.direction = 'out' order by m.created_at desc limit 1) as last_out
        from conversations cv
      )
      select c.id, a.id as agent_id, a.name as agent_name, a.active as agent_active,
             max(conv.last_in) as last_inbound_at, max(conv.last_out) as last_outbound_at,
             count(*) filter (where conv.status = 'human')::int as human,
             count(*) filter (where conv.status = 'ai' and conv.last_in >= ${window.since}::timestamptz and conv.last_in <= ${window.staleBefore}::timestamptz
                                and (conv.last_out is null or conv.last_out < conv.last_in))::int as unanswered
      from channels c left join agents a on a.id = c.agent_id left join conv on conv.channel_id = c.id
      group by c.id, a.id, a.name, a.active`);
    return rows.map((row) => ({
      channelId: String(row.id),
      agent: typeof row.agent_id === 'string' ? { id: row.agent_id, name: String(row.agent_name), active: row.agent_active === true } : null,
      lastInboundAt: date(row.last_inbound_at),
      lastOutboundAt: date(row.last_outbound_at),
      humanConversations: num(row.human),
      unansweredConversations: num(row.unanswered),
    }));
  }

  async listUsageTenants(month: UsageMonth): Promise<AdminUsageTenant[]> {
    const rows = await this.rows(sql`
      select tn.id, tn.name, tn.status, s.status as subscription_status, s.plan_key, coalesce(j.dead, 0)::int as dead, coalesce(j.failed, 0)::int as failed
      from tenants tn
      left join subscriptions s on s.tenant_id = tn.id
      left join (
        select tenant_id, count(*) filter (where status = 'dead') as dead, count(*) filter (where status = 'failed') as failed
        from ai_jobs
        where status in ('dead', 'failed') and updated_at >= ${month.start}::timestamptz and updated_at < ${month.end}::timestamptz
        group by tenant_id
      ) j on j.tenant_id = tn.id
      order by tn.created_at, tn.id`);
    return rows.map((row) => ({
      id: String(row.id),
      name: String(row.name),
      status: String(row.status),
      subscription: typeof row.subscription_status === 'string' ? { status: row.subscription_status, planKey: text(row.plan_key) } : null,
      aiJobs: { dead: num(row.dead), failed: num(row.failed) },
    }));
  }

  async tenantAiUsage(month: UsageMonth): Promise<{ aiReplies: number; designRuns: number }> {
    // Same definitions as the plan allowance (UsageRepository.countAgentReplies / countDesignRuns), bounded to the month
    const [row] = await this.rows(sql`
      select
        (select count(*) from messages where direction = 'out' and sender = 'agent'
           and created_at >= ${month.start}::timestamptz and created_at < ${month.end}::timestamptz)::int as replies,
        (select count(*) from design_runs where created_at >= ${month.start}::timestamptz and created_at < ${month.end}::timestamptz)::int as runs`);
    return { aiReplies: num(row?.replies), designRuns: num(row?.runs) };
  }
}
