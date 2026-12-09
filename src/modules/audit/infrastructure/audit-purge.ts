import type { PoolClient, Client } from 'pg';

export interface PurgeOptions {
  olderThanDays: number;
  apply: boolean;
  batchSize?: number;
  now?: Date;
}

export interface PurgeReport {
  cutoff: string;
  matching: number;
  deleted: number;
  applied: boolean;
}

type Queryable = Pick<Client | PoolClient, 'query'>;

/**
 * The only way entries leave the audit log: retention. Run it with the OWNER role (`DATABASE_MIGRATION_URL`), never the
 * runtime role (which has no DELETE privilege and cannot pass the append-only trigger). Each batch is its own transaction
 * that switches on `app.audit_purge`, the flag the trigger and the delete policy look for; dry run only counts.
 */
export async function purgeAuditLogs(client: Queryable, options: PurgeOptions): Promise<PurgeReport> {
  const cutoff = new Date((options.now ?? new Date()).getTime() - options.olderThanDays * 86_400_000);
  const batchSize = options.batchSize ?? 1_000;
  const scoped = async <T>(work: () => Promise<T>): Promise<T> => {
    await client.query('begin');
    try {
      await client.query(`select set_config('app.system', 'on', true), set_config('app.audit_purge', 'on', true)`);
      const result = await work();
      await client.query('commit');
      return result;
    } catch (error) {
      await client.query('rollback');
      throw error;
    }
  };

  const matching = await scoped(async () => Number((await client.query<{ n: string }>('select count(*) as n from audit_logs where occurred_at < $1', [cutoff])).rows[0]!.n));
  if (!options.apply) return { cutoff: cutoff.toISOString(), matching, deleted: 0, applied: false };

  let deleted = 0;
  for (;;) {
    const removed = await scoped(
      async () =>
        (
          await client.query(
            'delete from audit_logs where id in (select id from audit_logs where occurred_at < $1 order by occurred_at limit $2)',
            [cutoff, batchSize],
          )
        ).rowCount ?? 0,
    );
    deleted += removed;
    if (removed < batchSize) break;
  }
  return { cutoff: cutoff.toISOString(), matching, deleted, applied: true };
}
