import { and, asc, eq, gt, inArray, isNotNull, sql } from 'drizzle-orm';
import type { SecretContext } from '../shared/application/secret-vault.port';
import { DecryptionError, EnvelopeSecretVault } from '../shared/infrastructure/crypto/envelope-secret-vault';
import * as schema from '../shared/infrastructure/persistence/schema';
import type { TenantDatabase } from '../shared/infrastructure/persistence/tenant-database';
import { checkoutTokenPurpose } from '../modules/storefront/application/use-cases';
import { secretPurpose } from '../modules/payments/application/use-cases';
import { instanceTokenPurpose } from '../modules/assistant/application/instance-tokens';
import type { GatewayProvider } from '../modules/payments/domain/gateway-credentials';

export interface RewrapOptions {
  batchSize: number;
  /** Decrypts everything that would be moved (proving it can be read) but writes nothing. */
  dryRun: boolean;
  /** Resume after this tenant id (the report's `lastTenantId` of an interrupted run). */
  afterTenantId?: string | undefined;
  /** Only these tenants (e.g. a canary tenant before the whole platform). */
  tenantIds?: string[] | undefined;
}

export interface RewrapReport {
  activeKeyId: string;
  dryRun: boolean;
  tenants: number;
  /** Secrets moved to the active KEK (or that would be, in a dry run). */
  rewrapped: number;
  /** Rows that could not be decrypted: reported by table and id, never by content. */
  failed: Array<{ table: string; id: string; reason: 'undecryptable' | 'key_service_unavailable' }>;
  /** Rows changed by someone else between reading and writing; the next run picks them up. */
  conflicts: number;
  lastTenantId: string | null;
}

interface SecretRow {
  id: string;
  ciphertext: string;
  context: SecretContext;
}

interface Target {
  table: string;
  list(prefix: string, afterId: string | null, limit: number): Promise<SecretRow[]>;
  replace(row: SecretRow, ciphertext: string): Promise<boolean>;
}

const TENANT_PAGE = 200;

function targets(db: TenantDatabase, tenantId: string): Target[] {
  const credentials = schema.paymentCredentials;
  const checkouts = schema.checkoutRequests;
  const channels = schema.channels;
  return [
    {
      table: 'payment_credentials',
      async list(prefix, afterId, limit) {
        const rows = await db.tx
          .select({ id: credentials.id, storeId: credentials.storeId, provider: credentials.provider, ciphertext: credentials.secretCiphertext })
          .from(credentials)
          .where(and(sql`not starts_with(${credentials.secretCiphertext}, ${prefix})`, afterId ? gt(credentials.id, afterId) : undefined))
          .orderBy(asc(credentials.id))
          .limit(limit);
        return rows.map((row) => ({
          id: row.id,
          ciphertext: row.ciphertext,
          context: { tenantId, purpose: secretPurpose(row.provider as GatewayProvider, row.storeId) },
        }));
      },
      async replace(row, ciphertext) {
        const updated = await db.tx
          .update(credentials)
          .set({ secretCiphertext: ciphertext })
          .where(and(eq(credentials.id, row.id), eq(credentials.secretCiphertext, row.ciphertext)))
          .returning({ id: credentials.id });
        return updated.length > 0;
      },
    },
    {
      table: 'checkout_requests',
      async list(prefix, afterId, limit) {
        const rows = await db.tx
          .select({ id: checkouts.id, storeId: checkouts.storeId, ciphertext: checkouts.tokenCiphertext })
          .from(checkouts)
          .where(and(sql`not starts_with(${checkouts.tokenCiphertext}, ${prefix})`, afterId ? gt(checkouts.id, afterId) : undefined))
          .orderBy(asc(checkouts.id))
          .limit(limit);
        return rows.map((row) => ({ id: row.id, ciphertext: row.ciphertext, context: { tenantId, purpose: checkoutTokenPurpose(row.storeId) } }));
      },
      async replace(row, ciphertext) {
        const updated = await db.tx
          .update(checkouts)
          .set({ tokenCiphertext: ciphertext })
          .where(and(eq(checkouts.id, row.id), eq(checkouts.tokenCiphertext, row.ciphertext)))
          .returning({ id: checkouts.id });
        return updated.length > 0;
      },
    },
    {
      table: 'channels',
      async list(prefix, afterId, limit) {
        const rows = await db.tx
          .select({ id: channels.id, ciphertext: channels.instanceTokenCiphertext })
          .from(channels)
          .where(and(isNotNull(channels.instanceTokenCiphertext), sql`not starts_with(${channels.instanceTokenCiphertext}, ${prefix})`, afterId ? gt(channels.id, afterId) : undefined))
          .orderBy(asc(channels.id))
          .limit(limit);
        return rows.map((row) => ({ id: row.id, ciphertext: row.ciphertext!, context: { tenantId, purpose: instanceTokenPurpose(row.id) } }));
      },
      async replace(row, ciphertext) {
        const updated = await db.tx
          .update(channels)
          .set({ instanceTokenCiphertext: ciphertext })
          .where(and(eq(channels.id, row.id), eq(channels.instanceTokenCiphertext, row.ciphertext)))
          .returning({ id: channels.id });
        return updated.length > 0;
      },
    },
  ];
}

/**
 * Re-encrypts every stored secret that is not wrapped by the vault's active KEK. Safe to run repeatedly and to stop
 * at any point: rows already on the active KEK are skipped, each batch is its own tenant-scoped transaction, and a row
 * is only replaced if it still holds the ciphertext that was read (no lost updates). The key service is called outside
 * the database transactions, so a slow key service never holds row locks.
 */
export async function rewrapSecrets(
  db: TenantDatabase,
  vault: EnvelopeSecretVault,
  options: RewrapOptions,
  progress: (message: string) => void = () => undefined,
): Promise<RewrapReport> {
  const report: RewrapReport = { activeKeyId: vault.activeKeyId, dryRun: options.dryRun, tenants: 0, rewrapped: 0, failed: [], conflicts: 0, lastTenantId: options.afterTenantId ?? null };
  const prefix = `v1.${vault.activeKeyId}.`;

  for (;;) {
    // Every tenant owns a store, and the system scope may read stores to resolve tenants across the platform
    const after = report.lastTenantId;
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
      for (const target of targets(db, tenantId)) {
        let cursor: string | null = null;
        for (;;) {
          const rows: SecretRow[] = await db.run(tenantId, () => target.list(prefix, cursor, options.batchSize));
          if (rows.length === 0) break;
          cursor = rows[rows.length - 1]!.id;

          const replacements: Array<{ row: SecretRow; ciphertext: string }> = [];
          for (const row of rows) {
            try {
              const plaintext = await vault.decrypt(row.ciphertext, row.context);
              if (!options.dryRun) replacements.push({ row, ciphertext: await vault.encrypt(plaintext, row.context) });
              else report.rewrapped += 1;
            } catch (error) {
              report.failed.push({ table: target.table, id: row.id, reason: error instanceof DecryptionError ? 'undecryptable' : 'key_service_unavailable' });
            }
          }
          if (replacements.length > 0) {
            const outcomes = await db.run(tenantId, async () => {
              const results: boolean[] = [];
              for (const { row, ciphertext } of replacements) results.push(await target.replace(row, ciphertext));
              return results;
            });
            for (const replaced of outcomes) {
              if (replaced) report.rewrapped += 1;
              else report.conflicts += 1;
            }
          }
          if (rows.length < options.batchSize) break;
        }
      }
      report.tenants += 1;
      report.lastTenantId = tenantId;
      progress(`tenant ${tenantId} done (rewrapped so far: ${report.rewrapped}, failed: ${report.failed.length})`);
    }
  }
  return report;
}
