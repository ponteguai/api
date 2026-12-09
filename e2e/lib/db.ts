import { createRequire } from 'node:module';
import { join } from 'node:path';
import { REPOS } from './config.js';
import type { StackState } from './state.js';

interface PgClient {
  connect(): Promise<void>;
  query(sql: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>;
  end(): Promise<void>;
}

/**
 * Runs SQL as the database owner (the embedded or CI Postgres of the stack). Only for what no API route can do, e.g. making
 * a refund look old: the specs never create or read business data this way. `pg` comes from the API's own node_modules.
 */
export async function withOwnerDatabase<T>(state: Pick<StackState, 'database'>, work: (query: PgClient['query']) => Promise<T>): Promise<T> {
  const { Client } = createRequire(join(REPOS.api, 'package.json'))('pg') as { Client: new (options: { connectionString: string }) => PgClient };
  const client = new Client({ connectionString: state.database.adminUrl });
  await client.connect();
  try {
    return await work((sql, values) => client.query(sql, values));
  } finally {
    await client.end();
  }
}

/** Moves a refund `minutes` into the past, as if it had been requested that long ago (the stuck-refund rule is 15 minutes). */
export async function ageRefund(state: Pick<StackState, 'database'>, refundId: string, minutes: number): Promise<void> {
  const result = await withOwnerDatabase(state, (query) =>
    query(`update refunds set created_at = created_at - ($2 || ' minutes')::interval, updated_at = updated_at - ($2 || ' minutes')::interval where id = $1`, [refundId, String(minutes)]),
  );
  if (result.rowCount !== 1) throw new Error(`refund ${refundId} not found`);
}
