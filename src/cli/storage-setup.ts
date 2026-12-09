/**
 * Creates or updates the Supabase Storage bucket for product and store images.   pnpm storage:setup [--dry-run]
 *
 * Idempotent: the bucket ends up PUBLIC with file_size_limit = UPLOAD_MAX_BYTES and allowed_mime_types = jpeg, png, webp, avif
 * (a signed upload URL fixes the object path but not its size or type: the bucket is what enforces them).
 * Needs SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY (and STORAGE_BUCKET, UPLOAD_MAX_BYTES). Prints no secrets.
 */
import { setupBucket } from '../modules/storage/application/storage-maintenance';
import { SupabaseStorageAdmin } from '../modules/storage/infrastructure/supabase-admin';
import { loadEnv, resolveStorageProvider } from '../shared/infrastructure/config/env';

export function parseArguments(argv: string[]): { dryRun: boolean } {
  const parsed = { dryRun: false };
  for (const arg of argv) {
    if (arg === '--dry-run') parsed.dryRun = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return parsed;
}

async function main(): Promise<number> {
  const args = parseArguments(process.argv.slice(2));
  const env = loadEnv();
  if (resolveStorageProvider(env) !== 'supabase') {
    console.error('Supabase Storage is not configured (SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY).');
    return 1;
  }
  const admin = new SupabaseStorageAdmin({ supabaseUrl: env.SUPABASE_URL!, serviceRoleKey: env.SUPABASE_SERVICE_ROLE_KEY! });
  const result = await setupBucket(admin, env.STORAGE_BUCKET, env.UPLOAD_MAX_BYTES, args.dryRun);
  const verb = args.dryRun ? 'would ' : '';
  if (result.action === 'none') console.log(`bucket "${env.STORAGE_BUCKET}" already matches the upload policy: nothing to do`);
  else console.log(`bucket "${env.STORAGE_BUCKET}": ${verb}${result.action}: ${result.changes.join('; ')}${result.applied ? ' (done)' : ''}`);
  return 0;
}

if (require.main === module) {
  main().then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : 'storage setup failed');
      process.exit(1);
    },
  );
}
