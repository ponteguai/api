import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { DATABASE_ADMIN_URL, DB_MODE, PG_EMBEDDED_DIR, PORTS, REPOS, ROOT, STACK_DIR, LOG_DIR } from '../lib/config.js';
import { isPortOpen, startDetached, waitFor } from './process.js';

interface PgClient {
  connect(): Promise<void>;
  query(sql: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
  end(): Promise<void>;
}

/** `pg` comes from the API's own node_modules: no second copy is needed in this repo. */
function pgClient(connectionString: string): PgClient {
  const { Client } = createRequire(join(REPOS.api, 'package.json'))('pg') as { Client: new (options: { connectionString: string }) => PgClient };
  return new Client({ connectionString });
}

/** Starts the embedded server (returns its pid), or returns null when an external server is configured. */
export async function startDatabase(): Promise<number | null> {
  if (DB_MODE === 'external') {
    await waitFor('the external Postgres', async () => {
      const client = pgClient(DATABASE_ADMIN_URL);
      await client.connect();
      await client.end();
      return true;
    }, 60_000);
    return null;
  }

  if (!existsSync(join(PG_EMBEDDED_DIR, 'node_modules', 'embedded-postgres'))) {
    throw new Error(
      `embedded-postgres is not installed in ${PG_EMBEDDED_DIR}. Run: mkdir it, add a .npmrc with the public registry and "npm install embedded-postgres pg" there (or set PG_EMBEDDED_DIR), or point E2E_DATABASE_ADMIN_URL at a running Postgres.`,
    );
  }
  if (await isPortOpen(PORTS.database)) throw new Error(`Port ${PORTS.database} is already in use (is a previous stack still up? run "pnpm stack:down").`);

  const pid = startDetached('postgres', process.execPath, ['--import', 'tsx', join(ROOT, 'stack', 'embedded-pg.ts'), String(PORTS.database), join(STACK_DIR, 'pgdata'), PG_EMBEDDED_DIR], {
    cwd: ROOT,
  });
  await waitFor(
    'embedded Postgres',
    async () => {
      const log = existsSync(join(LOG_DIR, 'postgres.log')) ? readFileSync(join(LOG_DIR, 'postgres.log'), 'utf8') : '';
      if (/PG CREATED/.test(log)) return true;
      return log.slice(-300) || 'no output yet';
    },
    180_000,
    1000,
  );
  return pid;
}

/** The runtime role must not bypass RLS: create it from the API's own init script (idempotent). */
export async function createRoles(): Promise<void> {
  const client = pgClient(DATABASE_ADMIN_URL);
  await client.connect();
  try {
    const exists = await client.query("select 1 from pg_roles where rolname = 'platform_app'");
    if (exists.rows.length > 0) return;
    await client.query(readFileSync(join(REPOS.api, 'docker', 'initdb', '01-roles.sql'), 'utf8'));
  } finally {
    await client.end();
  }
}

/** Applies the API's migrations as the table owner, with the API's own script. */
export function migrate(): void {
  const result = spawnSync(process.execPath, ['--import', 'tsx', 'src/shared/infrastructure/persistence/migrate.ts'], {
    cwd: REPOS.api,
    env: { ...process.env, DATABASE_MIGRATION_URL: DATABASE_ADMIN_URL },
    encoding: 'utf8',
  });
  if (result.status !== 0) throw new Error(`Migrations failed:\n${result.stdout}\n${result.stderr}`);
  console.log(result.stdout.trim().split('\n').slice(-2).join('\n'));
}
