import { and, asc, eq, gt, inArray, sql } from 'drizzle-orm';
import type { SecretVault } from '../shared/application/secret-vault.port';
import { DecryptionError } from '../shared/infrastructure/crypto/envelope-secret-vault';
import * as schema from '../shared/infrastructure/persistence/schema';
import type { TenantDatabase } from '../shared/infrastructure/persistence/tenant-database';
import { secretPurpose } from '../modules/payments/application/use-cases';
import { deriveCredentialMode, type CredentialMode } from '../modules/payments/domain/gateway-credentials';

export interface BackfillModeOptions {
  batchSize: number;
  /** Decrypts and derives the mode of every credential (proving it can be read) but writes nothing. */
  dryRun: boolean;
  /** Resume after this tenant id (the report's `lastTenantId` of an interrupted run). */
  afterTenantId?: string | undefined;
  /** Only these tenants. */
  tenantIds?: string[] | undefined;
}

export interface BackfillModeReport {
  dryRun: boolean;
  tenants: number;
  /** Payment gateway credentials looked at. */
  scanned: number;
  /** Rows whose stored mode differed from the key's (changed, or that would be in a dry run). */
  updated: number;
  unchanged: number;
  /** Rows that could not be decrypted: reported by id, never by content. */
  failed: Array<{ id: string; reason: 'undecryptable' | 'key_service_unavailable' }>;
  /** Rows replaced by someone else between reading and writing; the next run picks them up. */
  conflicts: number;
  /** How many rows are `test` / `live` once the run is done (in a dry run: as they would be). */
  modes: Record<CredentialMode, number>;
  lastTenantId: string | null;
}

interface Row {
  id: string;
  storeId: string;
  ciphertext: string;
  mode: CredentialMode;
}

const TENANT_PAGE = 200;

/**
 * Sets `payment_credentials.mode` from the stored keys: migration `0024` can only default existing rows to `live` (a
 * migration must not decrypt), so this maintenance job decrypts each Pagar.me secret inside tenant-scoped transactions and
 * records `test` for `sk_test_` keys. Idempotent and resumable, never prints a secret, and only replaces a row that still holds
 * the ciphertext it read (so a tenant saving new credentials meanwhile is never overwritten with an old key's mode).
 * The key service is called outside the database transactions.
 */
export async function backfillCredentialMode(
  db: TenantDatabase,
  vault: SecretVault,
  options: BackfillModeOptions,
  progress: (message: string) => void = () => undefined,
): Promise<BackfillModeReport> {
  const report: BackfillModeReport = {
    dryRun: options.dryRun,
    tenants: 0,
    scanned: 0,
    updated: 0,
    unchanged: 0,
    failed: [],
    conflicts: 0,
    modes: { test: 0, live: 0 },
    lastTenantId: options.afterTenantId ?? null,
  };
  const credentials = schema.paymentCredentials;

  for (;;) {
    const after = report.lastTenantId;
    // Every tenant owns a store, and the system scope may read stores to resolve tenants across the platform
    const tenantIds = await db.runAsSystem(async () => {
      const rows = await db.tx
        .selectDistinct({ tenantId: schema.stores.tenantId })
        .from(schema.stores)
        .where(and(after ? gt(schema.stores.tenantId, after) : undefined, options.tenantIds ? inArray(schema.stores.tenantId, options.tenantIds) : undefined))
        .orderBy(asc(schema.stores.tenantId))
        .limit(TENANT_PAGE);
      return rows.map((row) => row.tenantId);
    });
    if (tenantIds.length === 0) break;

    for (const tenantId of tenantIds) {
      let cursor: string | null = null;
      for (;;) {
        const rows: Row[] = await db.run(tenantId, async () =>
          (
            await db.tx
              .select({ id: credentials.id, storeId: credentials.storeId, ciphertext: credentials.secretCiphertext, mode: credentials.mode })
              .from(credentials)
              .where(and(eq(credentials.provider, 'pagarme'), cursor ? gt(credentials.id, cursor) : undefined))
              .orderBy(asc(credentials.id))
              .limit(options.batchSize)
          ).map((row) => ({ ...row, mode: row.mode as CredentialMode })),
        );
        if (rows.length === 0) break;
        cursor = rows[rows.length - 1]!.id;

        const changes: Array<{ row: Row; mode: CredentialMode }> = [];
        for (const row of rows) {
          report.scanned += 1;
          try {
            const mode = deriveCredentialMode(await vault.decrypt(row.ciphertext, { tenantId, purpose: secretPurpose('pagarme', row.storeId) }));
            report.modes[mode] += 1;
            if (mode === row.mode) report.unchanged += 1;
            else if (options.dryRun) report.updated += 1;
            else changes.push({ row, mode });
          } catch (error) {
            report.failed.push({ id: row.id, reason: error instanceof DecryptionError ? 'undecryptable' : 'key_service_unavailable' });
          }
        }
        if (changes.length > 0) {
          const outcomes = await db.run(tenantId, async () => {
            const results: boolean[] = [];
            for (const { row, mode } of changes) {
              const updated = await db.tx
                .update(credentials)
                .set({ mode })
                .where(and(eq(credentials.id, row.id), eq(credentials.secretCiphertext, row.ciphertext), sql`${credentials.mode} <> ${mode}`))
                .returning({ id: credentials.id });
              results.push(updated.length > 0);
            }
            return results;
          });
          for (const applied of outcomes) {
            if (applied) report.updated += 1;
            else report.conflicts += 1;
          }
        }
      }
      report.tenants += 1;
      report.lastTenantId = tenantId;
      progress(`tenant ${tenantId} done`);
    }
  }
  return report;
}
