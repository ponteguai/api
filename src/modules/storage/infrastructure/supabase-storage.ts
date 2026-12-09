import { GatewayError } from '../../../shared/domain/errors';
import type { SignedUpload, StoragePort } from '../application/ports';
import { keyUnderBase } from '../domain/upload-policy';

export interface SupabaseStorageOptions {
  /** `https://<project>.supabase.co` (no trailing slash). */
  supabaseUrl: string;
  /** Server-side key: bypasses RLS, never leaves this process. */
  serviceRoleKey: string;
  bucket: string;
  /** Public base of the bucket (defaults to Supabase's own public URL; set it to put a CDN in front). */
  publicBaseUrl?: string;
  fetch?: typeof fetch;
  now?: () => Date;
  timeoutMs?: number;
}

/** Supabase signed upload URLs are valid for two hours (fixed by the service). */
const SIGNED_UPLOAD_TTL_MS = 2 * 60 * 60 * 1000;

const encodePath = (key: string) => key.split('/').map(encodeURIComponent).join('/');

/**
 * Supabase Storage over its REST API. The bucket must be public (images are served to every visitor) and should have
 * `file_size_limit` and `allowed_mime_types` set: a signed upload URL binds the object path but not the size or type, so
 * the bucket is what enforces them at the storage (`pnpm run doctor` checks it).
 */
export class SupabaseStorage implements StoragePort {
  readonly provider = 'supabase' as const;
  private readonly storageUrl: string;
  private readonly baseUrl: string;
  private readonly http: typeof fetch;
  private readonly now: () => Date;
  private readonly timeoutMs: number;

  constructor(private readonly options: SupabaseStorageOptions) {
    this.storageUrl = `${options.supabaseUrl.replace(/\/+$/, '')}/storage/v1`;
    this.baseUrl = (options.publicBaseUrl ?? `${this.storageUrl}/object/public/${options.bucket}`).replace(/\/+$/, '');
    this.http = options.fetch ?? fetch;
    this.now = options.now ?? (() => new Date());
    this.timeoutMs = options.timeoutMs ?? 8_000;
  }

  async createSignedUpload({ key, contentType }: { key: string; contentType: string; maxBytes: number }): Promise<SignedUpload> {
    const response = await this.call('POST', `/object/upload/sign/${this.options.bucket}/${encodePath(key)}`, { body: '{}' });
    if (!response.ok) throw new GatewayError(`image storage refused to create an upload URL (HTTP ${response.status})`);
    const body = (await response.json().catch(() => null)) as { url?: unknown } | null;
    if (!body || typeof body.url !== 'string' || !body.url.startsWith('/object/upload/sign/')) {
      throw new GatewayError('image storage returned an unexpected response');
    }
    return {
      uploadUrl: `${this.storageUrl}${body.url}`,
      method: 'PUT',
      // Objects have random keys and never change: cache for a year. No `x-upsert`: an upload can never overwrite.
      headers: { 'Content-Type': contentType, 'Cache-Control': 'max-age=31536000' },
      expiresAt: new Date(this.now().getTime() + SIGNED_UPLOAD_TTL_MS),
    };
  }

  publicUrl(key: string): string {
    return `${this.baseUrl}/${encodePath(key)}`;
  }

  keyFromPublicUrl(url: string): string | null {
    return keyUnderBase(url, this.baseUrl);
  }

  async delete(key: string): Promise<void> {
    const response = await this.call('DELETE', `/object/${this.options.bucket}/${encodePath(key)}`);
    if (!response.ok && response.status !== 404) throw new GatewayError(`image storage could not delete the object (HTTP ${response.status})`);
  }

  async exists(key: string): Promise<boolean> {
    const response = await this.call('HEAD', `/object/${this.options.bucket}/${encodePath(key)}`);
    if (response.ok) return true;
    // Supabase answers 400 (and sometimes 404) for a missing object
    if (response.status === 400 || response.status === 404) return false;
    throw new GatewayError(`image storage could not look up the object (HTTP ${response.status})`);
  }

  private async call(method: string, path: string, init: { body?: string } = {}): Promise<Response> {
    try {
      return await this.http(`${this.storageUrl}${path}`, {
        method,
        headers: {
          apikey: this.options.serviceRoleKey,
          Authorization: `Bearer ${this.options.serviceRoleKey}`,
          ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(init.body !== undefined ? { body: init.body } : {}),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      // The cause may mention the URL, never the key: keep it out anyway
      throw new GatewayError('image storage is unreachable');
    }
  }
}
