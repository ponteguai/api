import { ALLOWED_IMAGE_MIME_TYPES, parseObjectKey } from '../domain/upload-policy';
import type { BucketInfo, BucketSpec, StorageAdmin } from './ports';

export interface BucketPlan {
  action: 'create' | 'update' | 'none';
  changes: string[];
}

const sameSet = (a: readonly string[] | null, b: readonly string[]) => a !== null && a.length === b.length && [...a].sort().join() === [...b].sort().join();

/** What it takes to make the bucket match the upload policy: public, size capped, only the four image types. */
export function desiredBucket(maxBytes: number): BucketSpec {
  return { public: true, file_size_limit: maxBytes, allowed_mime_types: [...ALLOWED_IMAGE_MIME_TYPES] };
}

export function planBucket(existing: BucketInfo | null, desired: BucketSpec): BucketPlan {
  if (!existing) return { action: 'create', changes: ['create a public bucket'] };
  const changes: string[] = [];
  if (existing.public !== desired.public) changes.push('make it public');
  if (existing.file_size_limit !== desired.file_size_limit) changes.push(`file_size_limit ${existing.file_size_limit ?? 'unset'} -> ${desired.file_size_limit}`);
  if (!sameSet(existing.allowed_mime_types, desired.allowed_mime_types ?? [])) {
    changes.push(`allowed_mime_types ${existing.allowed_mime_types?.join(',') ?? 'unset'} -> ${(desired.allowed_mime_types ?? []).join(',')}`);
  }
  return { action: changes.length > 0 ? 'update' : 'none', changes };
}

/** Creates or updates the bucket (idempotent). With `dryRun` nothing is written. */
export async function setupBucket(admin: StorageAdmin, bucket: string, maxBytes: number, dryRun: boolean): Promise<BucketPlan & { applied: boolean }> {
  const desired = desiredBucket(maxBytes);
  const plan = planBucket(await admin.getBucket(bucket), desired);
  if (dryRun || plan.action === 'none') return { ...plan, applied: false };
  if (plan.action === 'create') await admin.createBucket(bucket, desired);
  else await admin.updateBucket(bucket, desired);
  return { ...plan, applied: true };
}

export interface SweepOptions {
  bucket: string;
  /** Keys referenced by products or store logos (from the database). */
  referenced: ReadonlySet<string>;
  /** Objects created after this instant are never touched (uploads in progress, forms not yet saved). */
  olderThan: Date;
  apply: boolean;
  batchSize?: number;
  /** Deleting while the reference scan found nothing would wipe the bucket if the database was wrong: refused unless set. */
  allowEmptyReferences?: boolean;
}

export interface SweepReport {
  scanned: number;
  referenced: number;
  keptRecent: number;
  keptUnknown: number;
  orphaned: number;
  orphanedBytes: number;
  deleted: number;
  applied: boolean;
  refused: string | null;
  sample: string[];
}

/**
 * Finds (and with `apply`, deletes) uploaded images that nothing references and that are old enough. Only objects that
 * look exactly like the ones this API generates are ever candidates: anything else in the bucket is left alone.
 */
export async function sweepStorage(admin: StorageAdmin, options: SweepOptions): Promise<SweepReport> {
  const report: SweepReport = { scanned: 0, referenced: 0, keptRecent: 0, keptUnknown: 0, orphaned: 0, orphanedBytes: 0, deleted: 0, applied: false, refused: null, sample: [] };
  const orphans: string[] = [];
  for await (const object of admin.listObjects(options.bucket)) {
    report.scanned += 1;
    if (!parseObjectKey(object.key)) report.keptUnknown += 1;
    else if (options.referenced.has(object.key)) report.referenced += 1;
    // Unknown age: keep
    else if (!object.createdAt || object.createdAt >= options.olderThan) report.keptRecent += 1;
    else {
      orphans.push(object.key);
      report.orphanedBytes += object.sizeBytes ?? 0;
    }
  }
  report.orphaned = orphans.length;
  report.sample = orphans.slice(0, 5);
  if (!options.apply || orphans.length === 0) return report;
  if (options.referenced.size === 0 && !options.allowEmptyReferences) {
    report.refused = 'no image is referenced by any product or store: refusing to delete (is DATABASE_URL the right database? use --allow-empty-references to override)';
    return report;
  }
  const batch = options.batchSize ?? 100;
  for (let i = 0; i < orphans.length; i += batch) report.deleted += await admin.deleteObjects(options.bucket, orphans.slice(i, i + batch));
  report.applied = true;
  return report;
}
