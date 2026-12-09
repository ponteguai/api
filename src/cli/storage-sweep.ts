/**
 * Finds uploaded images that nothing references and deletes them.
 *   pnpm storage:sweep [--older-than=24] [--apply] [--batch-size=100] [--allow-empty-references]
 *
 * DRY RUN BY DEFAULT: without --apply it only reports. An object is a candidate only when its key has exactly the shape
 * this API generates, no product `imageUrls` or store `logoUrl` references it, and it is older than --older-than hours
 * (default 24; uploads still being attached to a form are never touched). Runs as the runtime role (DATABASE_URL) and
 * reads the references in the system scope; the storage is reached with SUPABASE_SERVICE_ROLE_KEY.
 */
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { sweepStorage } from '../modules/storage/application/storage-maintenance';
import { DrizzleReferencedImageReader } from '../modules/storage/infrastructure/referenced-images';
import { SupabaseStorageAdmin } from '../modules/storage/infrastructure/supabase-admin';
import { createStorage } from '../modules/storage/storage.module';
import { loadEnv, resolveStorageProvider } from '../shared/infrastructure/config/env';
import * as schema from '../shared/infrastructure/persistence/schema';
import { TenantDatabase } from '../shared/infrastructure/persistence/tenant-database';

export interface SweepArguments {
  apply: boolean;
  olderThanHours: number;
  batchSize: number;
  allowEmptyReferences: boolean;
}

export function parseArguments(argv: string[]): SweepArguments {
  const parsed: SweepArguments = { apply: false, olderThanHours: 24, batchSize: 100, allowEmptyReferences: false };
  for (const arg of argv) {
    if (arg === '--apply') parsed.apply = true;
    else if (arg === '--dry-run') parsed.apply = false;
    else if (arg === '--allow-empty-references') parsed.allowEmptyReferences = true;
    else if (arg.startsWith('--older-than=')) {
      const hours = Number(arg.slice('--older-than='.length));
      if (!Number.isFinite(hours) || hours < 1 || hours > 24 * 365) throw new Error('--older-than must be a number of hours between 1 and 8760');
      parsed.olderThanHours = hours;
    } else if (arg.startsWith('--batch-size=')) {
      const size = Number(arg.slice('--batch-size='.length));
      if (!Number.isInteger(size) || size < 1 || size > 1000) throw new Error('--batch-size must be an integer between 1 and 1000');
      parsed.batchSize = size;
    } else throw new Error(`Unknown argument: ${arg}`);
  }
  if (argv.includes('--apply') && argv.includes('--dry-run')) throw new Error('--apply and --dry-run contradict each other');
  return parsed;
}

async function main(): Promise<number> {
  const args = parseArguments(process.argv.slice(2));
  const env = loadEnv();
  if (resolveStorageProvider(env) !== 'supabase') {
    console.error('Supabase Storage is not configured (SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY).');
    return 1;
  }
  const storage = createStorage(env)!;
  const admin = new SupabaseStorageAdmin({ supabaseUrl: env.SUPABASE_URL!, serviceRoleKey: env.SUPABASE_SERVICE_ROLE_KEY! });
  const pool = new Pool({ connectionString: env.DATABASE_URL, max: 2, connectionTimeoutMillis: 5_000 });
  try {
    const referenced = await new DrizzleReferencedImageReader(new TenantDatabase(drizzle({ client: pool, schema }))).keys(storage);
    const olderThan = new Date(Date.now() - args.olderThanHours * 3_600_000);
    console.log(`${args.apply ? 'APPLY' : 'DRY RUN'}: bucket "${env.STORAGE_BUCKET}", objects created before ${olderThan.toISOString()}, ${referenced.size} referenced key(s) in the database`);
    const report = await sweepStorage(admin, {
      bucket: env.STORAGE_BUCKET,
      referenced,
      olderThan,
      apply: args.apply,
      batchSize: args.batchSize,
      allowEmptyReferences: args.allowEmptyReferences,
    });
    console.log(JSON.stringify(report, null, 2));
    if (report.refused) {
      console.error(report.refused);
      return 1;
    }
    if (!args.apply && report.orphaned > 0) console.log(`Re-run with --apply to delete the ${report.orphaned} orphaned object(s).`);
    return 0;
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : 'storage sweep failed');
      process.exit(1);
    },
  );
}
