/**
 * Sets the test/live mode of stored payment gateway credentials.   pnpm run credentials:backfill-mode [--dry-run] [--batch-size=100] [--after=<tenant-id>] [--tenant=<tenant-id>]...
 *
 * Migration 0024 defaults existing credentials to `live` (a migration must not decrypt secrets); run this once after deploying to
 * mark the stores whose key is a sandbox key (`sk_test_...`) as `test`. Runs as the application's runtime role (DATABASE_URL), never as
 * the owner: every batch is a tenant-scoped transaction under row-level security. Safe to repeat and to interrupt; `--after` resumes.
 * Prints counts and row ids only, never secrets. Orders already placed keep `is_test = false` (history is not rewritten).
 */
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { loadEnv } from '../shared/infrastructure/config/env';
import { createSecretVault } from '../shared/infrastructure/crypto/kek-factory';
import * as schema from '../shared/infrastructure/persistence/schema';
import { TenantDatabase } from '../shared/infrastructure/persistence/tenant-database';
import { backfillCredentialMode } from './backfill-credential-mode';
import { parseArguments } from './kek-rewrap';

async function main(): Promise<number> {
  const args = parseArguments(process.argv.slice(2));
  const env = loadEnv();
  const { vault } = createSecretVault(env);
  const pool = new Pool({ connectionString: env.DATABASE_URL, max: 2, connectionTimeoutMillis: 5_000 });
  try {
    console.log(args.dryRun ? 'Dry run: nothing will be written' : 'Updating credential modes');
    const db = new TenantDatabase(drizzle({ client: pool, schema }));
    const report = await backfillCredentialMode(db, vault, args, console.log);
    console.log(JSON.stringify(report, null, 2));
    if (report.failed.length > 0) {
      console.error(`${report.failed.length} credential(s) could not be read: fix the cause (missing old KEK, key service) and run again.`);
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
      console.error(error instanceof Error ? error.message : 'backfill failed');
      process.exit(1);
    },
  );
}
