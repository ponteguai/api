import { Inject, Injectable } from '@nestjs/common';
import { sql, type SQL } from 'drizzle-orm';
import { scrubString } from '../../../shared/infrastructure/observability/redaction';
import { TenantDatabase } from '../../../shared/infrastructure/persistence/tenant-database';
import type { HealthSignals, HealthSignalsReader } from '../application/admin-health';

type Row = Record<string, unknown>;

const num = (value: unknown): number => Number(value ?? 0);

/** Counts only (system scope): the latest AI job error is the one free-text value, scrubbed and bounded. */
@Injectable()
export class DrizzleHealthSignalsReader implements HealthSignalsReader {
  constructor(@Inject(TenantDatabase) private readonly db: TenantDatabase) {}

  private async rows(query: SQL): Promise<Row[]> {
    return (await this.db.tx.execute(query)).rows;
  }

  // One after the other: the transaction owns a single connection
  async signals(since: Date, overdueAfterSeconds: number): Promise<HealthSignals> {
    const migrations = await this.rows(sql`select name from migrations.applied`);
    const jobs = await this.rows(sql`select status, count(*)::int as n from ai_jobs where status in ('dead', 'failed') and updated_at >= ${since.toISOString()}::timestamptz group by status`);
    const [retrying] = await this.rows(sql`select count(*)::int as n from ai_jobs where status = 'queued' and last_error is not null`);
    const [overdue] = await this.rows(sql`
      select count(*)::int as n, extract(epoch from now() - min(run_after))::int as oldest from ai_jobs
      where status = 'queued' and run_after < now() - make_interval(secs => ${overdueAfterSeconds}::int)`);
    const [latest] = await this.rows(sql`
      select last_error, updated_at from ai_jobs
      where last_error is not null and status in ('queued', 'failed', 'dead') and updated_at >= ${since.toISOString()}::timestamptz
      order by updated_at desc limit 1`);
    const [domains] = await this.rows(sql`select count(*)::int as n from store_domains where status = 'failed'`);
    const [fees] = await this.rows(sql`select count(*)::int as n from billing_fee_periods where status = 'invoiced' and period_end < now() - interval '14 days'`);

    const count = (status: string) => num(jobs.find((row) => row.status === status)?.n);
    const message = typeof latest?.last_error === 'string' ? scrubString(latest.last_error.replace(/\s+/g, ' ')).slice(0, 300) : null;
    return {
      migrationsApplied: migrations.map((row) => String(row.name)),
      aiJobs: {
        dead24h: count('dead'),
        failed24h: count('failed'),
        retrying: num(retrying?.n),
        overdue: num(overdue?.n),
        oldestOverdueSeconds: num(overdue?.n) > 0 ? num(overdue?.oldest) : null,
        latestError: message ? { message, at: new Date(latest!.updated_at as string | Date) } : null,
      },
      domainsFailed: num(domains?.n),
      feePeriodsOverdue: num(fees?.n),
    };
  }
}
