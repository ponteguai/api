import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { TenantDatabase } from '../../../shared/infrastructure/persistence/tenant-database';
import type { DashboardSummary, OrderStatusKey, SummaryReader } from '../application/ports';

const STATUSES: OrderStatusKey[] = ['pending_payment', 'paid', 'in_fulfillment', 'completed', 'cancelled'];
const TZ = 'America/Sao_Paulo';

type Row = Record<string, string | number | null>;

@Injectable()
export class DrizzleSummaryReader implements SummaryReader {
  constructor(@Inject(TenantDatabase) private readonly db: TenantDatabase) {}

  async read(): Promise<DashboardSummary> {
    const { tx } = this.db;
    const run = async (query: ReturnType<typeof sql>): Promise<Row[]> => (await tx.execute(query)).rows as Row[];

    // Operational counts and revenue are live-only: test orders are counted apart (`testOrders`) and never earn revenue
    const byStatusRows = await run(sql`select status, count(*)::int as n from orders where not is_test group by status`);
    const awaiting = await run(sql`
      select count(*)::int as n from orders o
      where o.status in ('paid', 'in_fulfillment') and not o.is_test`);
    const testOrders = await run(sql`select count(*)::int as n from orders where is_test`);

    // Same rules as the fee base: live orders only, paid, not cancelled, not fully refunded, net of partial refunds
    const revenue = await run(sql`
      with bounds as (
        select
          date_trunc('day', now() at time zone ${TZ}) as day_start,
          date_trunc('month', now() at time zone ${TZ}) as month_start
      ),
      paid as (
        select o.total_cents - o.refunded_cents as total_cents, o.paid_at at time zone ${TZ} as local_paid_at
        from orders o
        where o.paid_at is not null and not o.is_test and o.status <> 'cancelled' and o.refunded_cents < o.total_cents
          and not exists (select 1 from payments p where p.order_id = o.id and p.status = 'refunded')
      )
      select
        coalesce(sum(total_cents) filter (where local_paid_at >= (select day_start from bounds)), 0)::text as today,
        coalesce(sum(total_cents) filter (where local_paid_at >= (select month_start from bounds)), 0)::text as month,
        coalesce(sum(total_cents) filter (
          where local_paid_at >= (select month_start from bounds) - interval '1 month'
            and local_paid_at < (select month_start from bounds)), 0)::text as previous_month
      from paid`);

    const requests = await run(sql`select count(*)::int as n from order_requests where status = 'pending'`);
    const conversations = await run(sql`select count(*)::int as n from conversations where status = 'human'`);

    const byStatus = Object.fromEntries(STATUSES.map((status) => [status, 0])) as Record<OrderStatusKey, number>;
    for (const row of byStatusRows) byStatus[row.status as OrderStatusKey] = Number(row.n);

    const money = (value: string | number | null | undefined) => {
      const amount = Number(value ?? 0);
      if (!Number.isSafeInteger(amount)) throw new Error('revenue overflows the safe integer range');
      return amount;
    };
    return {
      orders: { byStatus, awaitingShipment: Number(awaiting[0]?.n ?? 0), testOrders: Number(testOrders[0]?.n ?? 0) },
      revenue: {
        todayCents: money(revenue[0]?.today),
        monthCents: money(revenue[0]?.month),
        previousMonthCents: money(revenue[0]?.previous_month),
      },
      pendingOrderRequests: Number(requests[0]?.n ?? 0),
      conversationsWithStaff: Number(conversations[0]?.n ?? 0),
    };
  }
}
