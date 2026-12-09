import { and, asc, eq, inArray, lt, sql, type SQL } from 'drizzle-orm';
import { isUniqueViolation } from '../../../shared/infrastructure/persistence/pg-errors';
import * as schema from '../../../shared/infrastructure/persistence/schema';
import type { TenantDatabase, Tx } from '../../../shared/infrastructure/persistence/tenant-database';
import type { AiJobQueue, AiJobRepository, AiJobStat, RecoveredJob } from '../application/ports';
import { MAX_DEBOUNCE_WAIT_MS, type AiJob, type AiJobStatus, type FailureOutcome } from '../domain/ai-job';

const jobs = schema.aiJobs;
const STALE_BATCH = 50;
const PURGE_BATCH = 1_000;

export interface AiJobQueueSettings {
  /** How long the agent waits for a customer's follow-up messages before answering. */
  debounceMs: number;
  maxAttempts: number;
  clock?: () => Date;
}

/** Writes jobs inside the caller's tenant transaction, next to the message that caused them. */
export class DrizzleAiJobQueue implements AiJobQueue {
  private readonly clock: () => Date;

  constructor(
    private readonly db: TenantDatabase,
    private readonly settings: AiJobQueueSettings,
  ) {
    this.clock = settings.clock ?? (() => new Date());
  }

  async enqueue(tenantId: string, conversationId: string): Promise<void> {
    const now = this.clock();
    const runAfter = new Date(now.getTime() + this.settings.debounceMs);
    await this.db.tx
      .insert(jobs)
      .values({ tenantId, conversationId, runAfter, maxAttempts: this.settings.maxAttempts, createdAt: now, updatedAt: now })
      // The partial unique index allows one queued job per conversation: a new message pushes it back (debounce),
      // but never past MAX_DEBOUNCE_WAIT_MS after it was first queued, and never earlier than a pending retry
      .onConflictDoUpdate({
        target: jobs.conversationId,
        targetWhere: sql`status = 'queued'`,
        set: {
          runAfter: sql`greatest(${jobs.runAfter}, least(excluded.run_after, ${jobs.createdAt} + ${MAX_DEBOUNCE_WAIT_MS}::double precision * interval '1 millisecond'))`,
          updatedAt: sql`excluded.updated_at`,
        },
      });
  }
}

const toJob = (row: Record<string, unknown>, workerId: string): AiJob => ({
  id: String(row.id),
  tenantId: String(row.tenant_id),
  conversationId: String(row.conversation_id),
  attempts: Number(row.attempts),
  maxAttempts: Number(row.max_attempts),
  lockedBy: workerId,
});

export class DrizzleAiJobRepository implements AiJobRepository {
  constructor(private readonly db: TenantDatabase) {}

  async claim(workerId: string, limit: number, now: Date, onlyTenantIds?: readonly string[]): Promise<AiJob[]> {
    const tenantFilter = onlyTenantIds
      ? sql`and j.tenant_id in (${sql.join(onlyTenantIds.map((id) => sql`${id}::uuid`), sql`, `)})`
      : sql``;
    const result = await this.db.tx.execute(sql`
      with due as (
        select j.id from ai_jobs j
        where j.status = 'queued'
          and j.run_after <= ${now}::timestamptz
          ${tenantFilter}
          -- jobs of a suspended tenant wait (they run again if it is reinstated)
          and not exists (select 1 from tenants t where t.id = j.tenant_id and t.status = 'suspended')
          and not exists (select 1 from ai_jobs r where r.conversation_id = j.conversation_id and r.status = 'running')
        order by j.run_after, j.id
        limit ${limit}
        for update skip locked
      )
      update ai_jobs a
      set status = 'running', locked_by = ${workerId}, locked_at = ${now}::timestamptz, attempts = a.attempts + 1, updated_at = ${now}::timestamptz
      from due
      where a.id = due.id
      returning a.id, a.tenant_id, a.conversation_id, a.attempts, a.max_attempts`);
    return result.rows.map((row) => toJob(row, workerId));
  }

  async heartbeat(job: AiJob, now: Date): Promise<boolean> {
    const rows = await this.db.tx.update(jobs).set({ lockedAt: now }).where(this.owned(job)).returning({ id: jobs.id });
    return rows.length > 0;
  }

  async complete(job: AiJob, now: Date): Promise<boolean> {
    const rows = await this.db.tx
      .update(jobs)
      .set({ status: 'done', lockedBy: null, lockedAt: null, updatedAt: now })
      .where(this.owned(job))
      .returning({ id: jobs.id });
    return rows.length > 0;
  }

  async fail(job: AiJob, error: string, retryAt: Date | null, now: Date): Promise<FailureOutcome> {
    return this.release(this.db.tx, this.owned(job), error, retryAt, now);
  }

  async recoverStale(staleBefore: Date, now: Date, retryAt: (attempts: number) => Date, onlyTenantIds?: readonly string[]): Promise<RecoveredJob[]> {
    const stale = await this.db.tx
      .select()
      .from(jobs)
      .where(and(eq(jobs.status, 'running'), lt(jobs.lockedAt, staleBefore), onlyTenantIds ? inArray(jobs.tenantId, [...onlyTenantIds]) : undefined))
      .orderBy(asc(jobs.lockedAt))
      .limit(STALE_BATCH)
      .for('update', { skipLocked: true });

    const recovered: RecoveredJob[] = [];
    for (const row of stale) {
      // The attempt was already counted when the job was claimed, so a job that keeps killing its worker still ends dead
      const outcome = await this.release(
        this.db.tx,
        and(eq(jobs.id, row.id), eq(jobs.status, 'running')),
        'the worker holding this job stopped responding (crash or stall)',
        row.attempts < row.maxAttempts ? retryAt(row.attempts) : null,
        now,
      );
      recovered.push({ tenantId: row.tenantId, conversationId: row.conversationId, attempts: row.attempts, outcome });
    }
    return recovered;
  }

  async purge(doneBefore: Date, deadBefore: Date): Promise<number> {
    const result = await this.db.tx.execute(sql`
      delete from ai_jobs where id in (
        select id from ai_jobs
        where (status in ('done', 'failed') and updated_at < ${doneBefore}::timestamptz)
           or (status = 'dead' and updated_at < ${deadBefore}::timestamptz)
        limit ${PURGE_BATCH}
      )`);
    return result.rowCount ?? 0;
  }

  async stats(now: Date): Promise<AiJobStat[]> {
    const result = await this.db.tx.execute(sql`
      select status, count(*)::int as count,
        min(case status when 'queued' then run_after when 'running' then locked_at when 'dead' then updated_at end) as oldest
      from ai_jobs group by status`);
    return result.rows.map((row) => {
      const oldest = row.oldest ? new Date(row.oldest as string | Date) : null;
      return {
        status: row.status as AiJobStatus,
        count: Number(row.count),
        oldestAgeSeconds: oldest ? Math.max(0, Math.round((now.getTime() - oldest.getTime()) / 1000)) : null,
      };
    });
  }

  private owned(job: AiJob) {
    return and(eq(jobs.id, job.id), eq(jobs.status, 'running'), eq(jobs.lockedBy, job.lockedBy));
  }

  /**
   * Takes a running job out of `running`: back to `queued` for a retry, or `dead`. A retry gives way to a newer queued
   * job of the same conversation (that one will read the whole conversation anyway): the unique index turns the clash into
   * `failed`.
   */
  private async release(tx: Tx, where: SQL | undefined, error: string, retryAt: Date | null, now: Date): Promise<FailureOutcome> {
    const lastError = error.slice(0, 1_000);
    if (retryAt === null) {
      const rows = await tx.update(jobs).set({ status: 'dead', lockedBy: null, lockedAt: null, lastError, updatedAt: now }).where(where).returning({ id: jobs.id });
      return rows.length > 0 ? 'dead' : 'lost';
    }
    try {
      // A savepoint: the unique violation must not poison the surrounding transaction
      const rows = await tx.transaction((savepoint) =>
        savepoint.update(jobs).set({ status: 'queued', runAfter: retryAt, lockedBy: null, lockedAt: null, lastError, updatedAt: now }).where(where).returning({ id: jobs.id }),
      );
      return rows.length > 0 ? 'retry' : 'lost';
    } catch (cause) {
      if (!isUniqueViolation(cause)) throw cause;
      const rows = await tx.update(jobs).set({ status: 'failed', lockedBy: null, lockedAt: null, lastError, updatedAt: now }).where(where).returning({ id: jobs.id });
      return rows.length > 0 ? 'superseded' : 'lost';
    }
  }
}
