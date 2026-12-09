/**
 * Deletes audit log entries older than the retention period (the only way entries leave the append-only table).
 *   pnpm audit:purge [--older-than-days=730] [--dry-run | --apply] [--batch-size=1000]
 *
 * DRY RUN BY DEFAULT: without --apply it only counts what would go. The period defaults to AUDIT_RETENTION_DAYS (730).
 * Needs the OWNER role: DATABASE_MIGRATION_URL (the runtime role cannot delete from audit_logs by design).
 */
import { Client } from 'pg';
import { purgeAuditLogs } from '../modules/audit/infrastructure/audit-purge';

export interface PurgeArguments {
  olderThanDays: number;
  apply: boolean;
  batchSize: number;
}

const MIN_DAYS = 30;
const MAX_DAYS = 3650;

export function parseArguments(argv: string[], env: NodeJS.ProcessEnv = process.env): PurgeArguments {
  const fromEnv = env.AUDIT_RETENTION_DAYS ? Number(env.AUDIT_RETENTION_DAYS) : 730;
  const parsed: PurgeArguments = { olderThanDays: fromEnv, apply: false, batchSize: 1_000 };
  const days = (value: number) => {
    if (!Number.isInteger(value) || value < MIN_DAYS || value > MAX_DAYS) throw new Error(`the retention must be a whole number of days between ${MIN_DAYS} and ${MAX_DAYS}`);
    return value;
  };
  for (const arg of argv) {
    if (arg === '--apply') parsed.apply = true;
    else if (arg === '--dry-run') parsed.apply = false;
    else if (arg.startsWith('--older-than-days=')) parsed.olderThanDays = days(Number(arg.slice('--older-than-days='.length)));
    else if (arg.startsWith('--batch-size=')) {
      const size = Number(arg.slice('--batch-size='.length));
      if (!Number.isInteger(size) || size < 1 || size > 10_000) throw new Error('--batch-size must be an integer between 1 and 10000');
      parsed.batchSize = size;
    } else throw new Error(`Unknown argument: ${arg}`);
  }
  if (argv.includes('--apply') && argv.includes('--dry-run')) throw new Error('--apply and --dry-run contradict each other');
  days(parsed.olderThanDays);
  return parsed;
}

async function main(): Promise<number> {
  const args = parseArguments(process.argv.slice(2));
  const url = process.env.DATABASE_MIGRATION_URL;
  if (!url) throw new Error('DATABASE_MIGRATION_URL (the owner role) is required');
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    const report = await purgeAuditLogs(client, { olderThanDays: args.olderThanDays, apply: args.apply, batchSize: args.batchSize });
    console.log(`${args.apply ? 'APPLY' : 'DRY RUN'}: entries older than ${report.cutoff} (${args.olderThanDays} days)`);
    console.log(JSON.stringify(report, null, 2));
    if (!args.apply && report.matching > 0) console.log(`Re-run with --apply to delete the ${report.matching} entr${report.matching === 1 ? 'y' : 'ies'}.`);
    return 0;
  } finally {
    await client.end();
  }
}

if (require.main === module) {
  main().then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : 'audit purge failed');
      process.exit(1);
    },
  );
}
