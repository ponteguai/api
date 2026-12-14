import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { TenantDatabase } from '../../../shared/infrastructure/persistence/tenant-database';
import { ANALYTICS_TIME_ZONE, EMPTY_COUNTS, NO_AGENT_NAME, type AgentFunnelRow } from '../domain/agent-funnel';
import type { AgentFunnelQuery, AgentFunnelReader } from '../application/get-agent-funnel';

const NO_AGENT_KEY = '00000000-0000-0000-0000-000000000000';

type Row = Record<string, string | number | null>;

const money = (value: string | number | null | undefined) => {
  const amount = Number(value ?? 0);
  if (!Number.isSafeInteger(amount)) throw new Error('analytics amount overflows the safe integer range');
  return amount;
};

@Injectable()
export class DrizzleAgentFunnelReader implements AgentFunnelReader {
  constructor(@Inject(TenantDatabase) private readonly db: TenantDatabase) {}

  async read({ from, to, storeId }: AgentFunnelQuery): Promise<AgentFunnelRow[]> {
    const store = storeId ? sql`and ch.store_id = ${storeId}::uuid` : sql``;
    // One scan of the cohort (conversations started in the period) and one of the agent replies sent in it, both RLS-scoped by the tenant transaction.
    // Orders and requests are looked up only for the cohort's conversations; test and cancelled orders are left out.
    const result = await this.db.tx.execute(sql`
      with bounds as (
        select (${from}::date)::timestamp at time zone ${ANALYTICS_TIME_ZONE} as start_at,
               ((${to}::date) + 1)::timestamp at time zone ${ANALYTICS_TIME_ZONE} as end_at
      ),
      cohort as (
        select c.id,
               coalesce(a.id, ${NO_AGENT_KEY}::uuid) as agent_key,
               a.name as agent_name,
               exists (select 1 from messages m where m.conversation_id = c.id and m.direction = 'out' and m.sender = 'agent') as answered,
               (c.status = 'human' or exists (select 1 from messages m where m.conversation_id = c.id and m.sender = 'staff')) as handed_off
        from conversations c
        join channels ch on ch.id = c.channel_id
        left join agents a on a.id = ch.agent_id
        where c.created_at >= (select start_at from bounds) and c.created_at < (select end_at from bounds) ${store}
      ),
      requests as (
        select r.conversation_id, count(*) as total, count(*) filter (where r.status = 'approved') as approved
        from order_requests r
        where r.conversation_id in (select id from cohort)
        group by r.conversation_id
      ),
      placed as (
        select o.conversation_id,
               count(*) as total,
               count(*) filter (where o.paid_at is not null) as paid,
               coalesce(sum(o.total_cents - o.refunded_cents) filter (where o.paid_at is not null), 0) as revenue,
               coalesce(sum(o.refunded_cents) filter (where o.paid_at is not null), 0) as refunded
        from orders o
        where o.conversation_id in (select id from cohort) and not o.is_test and o.status <> 'cancelled'
        group by o.conversation_id
      ),
      funnel as (
        select cohort.agent_key, cohort.agent_name,
               count(*)::int as conversations,
               count(*) filter (where cohort.answered)::int as answered,
               count(*) filter (where cohort.handed_off)::int as handed_off,
               coalesce(sum(requests.total), 0)::int as custom_requests,
               coalesce(sum(requests.approved), 0)::int as quotes_approved,
               coalesce(sum(placed.total), 0)::int as orders,
               coalesce(sum(placed.paid), 0)::int as paid_orders,
               coalesce(sum(placed.revenue), 0)::text as revenue_cents,
               coalesce(sum(placed.refunded), 0)::text as refunded_cents,
               0::int as ai_replies
        from cohort
        left join requests on requests.conversation_id = cohort.id
        left join placed on placed.conversation_id = cohort.id
        group by cohort.agent_key, cohort.agent_name
      ),
      replies as (
        select coalesce(a.id, ${NO_AGENT_KEY}::uuid) as agent_key, a.name as agent_name,
               0::int as conversations, 0::int as answered, 0::int as handed_off, 0::int as custom_requests, 0::int as quotes_approved,
               0::int as orders, 0::int as paid_orders, '0'::text as revenue_cents, '0'::text as refunded_cents,
               count(*)::int as ai_replies
        from messages m
        join conversations c on c.id = m.conversation_id
        join channels ch on ch.id = c.channel_id
        left join agents a on a.id = ch.agent_id
        where m.direction = 'out' and m.sender = 'agent'
          and m.created_at >= (select start_at from bounds) and m.created_at < (select end_at from bounds) ${store}
        group by a.id, a.name
      )
      select * from funnel
      union all
      select * from replies`);

    const byAgent = new Map<string, AgentFunnelRow>();
    for (const row of result.rows as Row[]) {
      const key = String(row.agent_key);
      const merged = byAgent.get(key) ?? {
        ...EMPTY_COUNTS,
        agentId: key === NO_AGENT_KEY ? null : key,
        name: typeof row.agent_name === 'string' ? row.agent_name : NO_AGENT_NAME,
      };
      merged.conversations += Number(row.conversations);
      merged.answered += Number(row.answered);
      merged.handedOff += Number(row.handed_off);
      merged.customRequests += Number(row.custom_requests);
      merged.quotesApproved += Number(row.quotes_approved);
      merged.orders += Number(row.orders);
      merged.paidOrders += Number(row.paid_orders);
      merged.revenueCents += money(row.revenue_cents);
      merged.refundedCents += money(row.refunded_cents);
      merged.aiReplies += Number(row.ai_replies);
      byAgent.set(key, merged);
    }
    return [...byAgent.values()].sort((a, b) => b.conversations - a.conversations || b.aiReplies - a.aiReplies || a.name.localeCompare(b.name));
  }
}
