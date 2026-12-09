import { randomUUID } from 'node:crypto';
import type { TenantTransactionRunner } from '../../../shared/application/tenant-transaction-runner.port';
import { NotFoundError, RateLimitedError, UnavailableError } from '../../../shared/domain/errors';
import { assertUuid } from '../../../shared/domain/validation';
import type { StoreRepository } from '../../tenancy/application/ports';
import { buildObjectKey, parseUploadRequest } from '../domain/upload-policy';
import type { StoragePort } from './ports';

export interface UploadLimiter {
  consume(subject: string): Promise<{ allowed: boolean; retryAfterSeconds: number; degraded: boolean }>;
}

export interface UploadTicket {
  uploadUrl: string;
  method: 'PUT';
  headers: Record<string, string>;
  publicUrl: string;
  expiresAt: string;
  maxBytes: number;
}

/** Hands the dashboard a signed URL to upload one image of a store; the bytes go straight to the storage. */
export class CreateStoreUpload {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly stores: StoreRepository,
    private readonly storage: StoragePort | null,
    private readonly limiter: UploadLimiter,
    private readonly maxBytes: number,
    private readonly newId: () => string = randomUUID,
  ) {}

  async execute(
    tenantId: string,
    storeId: string,
    input: { contentType?: unknown; sizeBytes?: unknown; purpose?: unknown },
  ): Promise<UploadTicket> {
    assertUuid(storeId, 'storeId');
    // Cheap validation first: a malformed request must not burn the store's allowance
    const upload = parseUploadRequest(input, this.maxBytes);
    if (!this.storage) throw new UnavailableError('image uploads are not configured on this server');

    const store = await this.runner.run(tenantId, () => this.stores.findById(storeId));
    if (!store) throw new NotFoundError('Store', storeId);

    const limit = await this.limiter.consume(`${tenantId}:${storeId}`);
    if (!limit.allowed) {
      if (limit.degraded) throw new UnavailableError('uploads are temporarily unavailable, try again in a moment');
      throw new RateLimitedError('too many upload requests for this store, try again shortly', limit.retryAfterSeconds);
    }

    const key = buildObjectKey({ tenantId, storeId, purpose: upload.purpose, id: this.newId(), contentType: upload.contentType });
    const signed = await this.storage.createSignedUpload({ key, contentType: upload.contentType, maxBytes: this.maxBytes });
    return {
      uploadUrl: signed.uploadUrl,
      method: signed.method,
      headers: signed.headers,
      publicUrl: this.storage.publicUrl(key),
      expiresAt: signed.expiresAt.toISOString(),
      maxBytes: this.maxBytes,
    };
  }
}
