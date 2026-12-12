export interface SignedUpload {
  uploadUrl: string;
  method: 'PUT';
  /** Headers the client must send with the upload, exactly as given. */
  headers: Record<string, string>;
  expiresAt: Date;
}

/** Object storage for public images. Keys are `<tenant>/<store>/<purpose>/<uuid>.<ext>` (see the upload policy). */
export interface StoragePort {
  readonly provider: 'supabase' | 'local';
  /** A short-lived URL the browser uploads to directly: file bytes never pass through this API. */
  createSignedUpload(input: { key: string; contentType: string; maxBytes: number }): Promise<SignedUpload>;
  publicUrl(key: string): string;
  /** The object key when `url` points at this storage (whatever follows the base), otherwise null. */
  keyFromPublicUrl(url: string): string | null;
  delete(key: string): Promise<void>;
  exists(key: string): Promise<boolean>;
}

export const STORAGE_PORT = Symbol('StoragePort');

export interface BucketSpec {
  public: boolean;
  file_size_limit: number | null;
  allowed_mime_types: string[] | null;
}

export interface BucketInfo extends BucketSpec {
  id: string;
  name: string;
}

export interface StorageObjectInfo {
  /** Full key inside the bucket: `<tenant>/<store>/<purpose>/<file>`. */
  key: string;
  createdAt: Date | null;
  sizeBytes: number | null;
}

/** Administration of the bucket itself (not of what the API serves to tenants). */
export interface StorageAdmin {
  getBucket(id: string): Promise<BucketInfo | null>;
  createBucket(id: string, spec: BucketSpec): Promise<void>;
  updateBucket(id: string, spec: BucketSpec): Promise<void>;
  /** Every object of the bucket (or under `prefix`), walking the folders. */
  listObjects(bucket: string, prefix?: string): AsyncGenerator<StorageObjectInfo>;
  /** Deletes up to a few hundred keys in one call; returns how many the storage reports as removed. */
  deleteObjects(bucket: string, keys: string[]): Promise<number>;
}

/** Null when no storage is configured. */
export type OptionalStorage = StoragePort | null;

/** Removes every object a tenant ever uploaded (keys under `<tenantId>/`), for the platform deletion of the tenant. */
export interface TenantStorageEraser {
  /** Idempotent: returns how many objects were removed (0 when there was nothing left). */
  deleteTenantObjects(tenantId: string): Promise<number>;
}

export const TENANT_STORAGE_ERASER = Symbol('TenantStorageEraser');
