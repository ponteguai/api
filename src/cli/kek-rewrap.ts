/**
 * Re-encrypts stored secrets with the current KEK.   pnpm kek:rewrap [--dry-run] [--batch-size=100] [--after=<tenant-id>] [--tenant=<tenant-id>]...
 *
 * Runs as the application's runtime role (DATABASE_URL), never as the owner: every batch is a tenant-scoped
 * transaction under row-level security. Safe to repeat and to interrupt; `--after` resumes from the last tenant printed.
 * Prints counts and row ids only, never secrets.
 */
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { loadEnv } from '../shared/infrastructure/config/env';
import { createSecretVault } from '../shared/infrastructure/crypto/kek-factory';
import * as schema from '../shared/infrastructure/persistence/schema';
import { TenantDatabase } from '../shared/infrastructure/persistence/tenant-database';
import { rewrapSecrets } from './rewrap-secrets';

export interface CliArguments {
  dryRun: boolean;
  batchSize: number;
  afterTenantId?: string;
  tenantIds?: string[];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseArguments(argv: string[]): CliArguments {
  const parsed: CliArguments = { dryRun: false, batchSize: 100 };
  for (const arg of argv) {
    if (arg === '--dry-run') parsed.dryRun = true;
    else if (arg.startsWith('--batch-size=')) {
      const size = Number(arg.slice('--batch-size='.length));
      if (!Number.isInteger(size) || size < 1 || size > 1000) throw new Error('--batch-size must be an integer between 1 and 1000');
      parsed.batchSize = size;
    } else if (arg.startsWith('--after=')) {
      const id = arg.slice('--after='.length);
      if (!UUID.test(id)) throw new Error('--after must be a tenant UUID');
      parsed.afterTenantId = id;
    } else if (arg.startsWith('--tenant=')) {
      const id = arg.slice('--tenant='.length);
      if (!UUID.test(id)) throw new Error('--tenant must be a tenant UUID');
      parsed.tenantIds = [...(parsed.tenantIds ?? []), id];
    } else throw new Error(`Unknown argument: ${arg}`);
  }
  return parsed;
}

async function main(): Promise<number> {
  const args = parseArguments(process.argv.slice(2));
  const env = loadEnv();
  const { vault } = createSecretVault(env);
  const pool = new Pool({ connectionString: env.DATABASE_URL, max: 2, connectionTimeoutMillis: 5_000 });
  try {
    console.log(`Active KEK: ${vault.activeKeyId}${args.dryRun ? ' (dry run: nothing will be written)' : ''}`);
    const db = new TenantDatabase(drizzle({ client: pool, schema }));
    const report = await rewrapSecrets(db, vault, args, console.log);
    console.log(JSON.stringify(report, null, 2));
    if (report.failed.length > 0) {
      console.error(`${report.failed.length} secret(s) could not be processed: fix the cause (missing old KEK, key service) and run again.`);
      return 1;
    }
    return 0;
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : 'rewrap failed');
      process.exit(1);
    },
  );
}
