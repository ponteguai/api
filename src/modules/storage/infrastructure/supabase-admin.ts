import { GatewayError } from '../../../shared/domain/errors';
import type { BucketInfo, BucketSpec, StorageAdmin, StorageObjectInfo } from '../application/ports';
export interface SupabaseAdminOptions {
  supabaseUrl: string;
  serviceRoleKey: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  /** Entries per list call (the storage caps it at 100 by default). */
  pageSize?: number;
}

interface ListEntry {
  name: string;
  id: string | null;
  created_at?: string | null;
  metadata?: { size?: number } | null;
}

/** Supabase Storage REST API (`/storage/v1`), service role. */
export class SupabaseStorageAdmin implements StorageAdmin {
  private readonly storageUrl: string;
  private readonly http: typeof fetch;
  private readonly pageSize: number;

  constructor(private readonly options: SupabaseAdminOptions) {
    this.storageUrl = `${options.supabaseUrl.replace(/\/+$/, '')}/storage/v1`;
    this.http = options.fetch ?? fetch;
    this.pageSize = options.pageSize ?? 100;
  }

  async getBucket(id: string): Promise<BucketInfo | null> {
    const response = await this.call('GET', `/bucket/${encodeURIComponent(id)}`);
    if (response.status === 404 || response.status === 400) return null;
    if (!response.ok) throw new GatewayError(`storage refused the bucket lookup (HTTP ${response.status})`);
    return (await response.json()) as BucketInfo;
  }

  async createBucket(id: string, spec: BucketSpec): Promise<void> {
    const response = await this.call('POST', '/bucket', { id, name: id, ...spec });
    if (!response.ok) throw new GatewayError(`storage refused to create the bucket (HTTP ${response.status})`);
  }

  async updateBucket(id: string, spec: BucketSpec): Promise<void> {
    const response = await this.call('PUT', `/bucket/${encodeURIComponent(id)}`, spec);
    if (!response.ok) throw new GatewayError(`storage refused to update the bucket (HTTP ${response.status})`);
  }

  async *listObjects(bucket: string, prefix = ''): AsyncGenerator<StorageObjectInfo> {
    for (let offset = 0; ; offset += this.pageSize) {
      const response = await this.call('POST', `/object/list/${encodeURIComponent(bucket)}`, {
        prefix,
        limit: this.pageSize,
        offset,
        sortBy: { column: 'name', order: 'asc' },
      });
      if (!response.ok) throw new GatewayError(`storage refused to list objects (HTTP ${response.status})`);
      const entries = (await response.json()) as ListEntry[];
      for (const entry of entries) {
        const path = prefix ? `${prefix}/${entry.name}` : entry.name;
        // Folders come back without an id
        if (entry.id === null) yield* this.listObjects(bucket, path);
        else yield { key: path, createdAt: entry.created_at ? new Date(entry.created_at) : null, sizeBytes: entry.metadata?.size ?? null };
      }
      if (entries.length < this.pageSize) return;
    }
  }

  async deleteObjects(bucket: string, keys: string[]): Promise<number> {
    if (keys.length === 0) return 0;
    const response = await this.call('DELETE', `/object/${encodeURIComponent(bucket)}`, { prefixes: keys });
    if (!response.ok) throw new GatewayError(`storage refused to delete objects (HTTP ${response.status})`);
    const removed: unknown = await response.json().catch(() => []);
    return Array.isArray(removed) ? removed.length : 0;
  }

  private async call(method: string, path: string, body?: unknown): Promise<Response> {
    try {
      return await this.http(`${this.storageUrl}${path}`, {
        method,
        headers: {
          apikey: this.options.serviceRoleKey,
          Authorization: `Bearer ${this.options.serviceRoleKey}`,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 15_000),
      });
    } catch {
      throw new GatewayError('image storage is unreachable');
    }
  }
}
