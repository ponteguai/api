import { createHmac } from 'node:crypto';
import { Global, Logger, Module } from '@nestjs/common';
import { IMAGE_REFERENCES, type ImageReferences } from '../../shared/application/image-references.port';
import { RATE_LIMIT_STORE, type RateLimitStore } from '../../shared/application/rate-limit-store.port';
import { TENANT_TRANSACTION_RUNNER, type TenantTransactionRunner } from '../../shared/application/tenant-transaction-runner.port';
import { ENV, resolveStorageProvider, type Env } from '../../shared/infrastructure/config/env';
import { RateLimiter } from '../../shared/infrastructure/http/rate-limit';
import { MetricsService } from '../../shared/infrastructure/observability/metrics';
import { IdentityModule } from '../identity/identity.module';
import { STORE_REPOSITORY, type StoreRepository } from '../tenancy/application/ports';
import { TenancyModule } from '../tenancy/tenancy.module';
import { StorageImageReferences } from './application/image-references';
import { STORAGE_PORT, TENANT_STORAGE_ERASER, type StoragePort, type TenantStorageEraser } from './application/ports';
import { CreateStoreUpload } from './application/use-cases';
import { LocalStorage } from './infrastructure/local-storage';
import { LocalUploadsController, StoreUploadsController } from './infrastructure/storage.controllers';
import { SupabaseStorageAdmin } from './infrastructure/supabase-admin';
import { SupabaseStorage } from './infrastructure/supabase-storage';
import { LocalTenantStorageEraser, SupabaseTenantStorageEraser } from './infrastructure/tenant-storage-eraser';

const logger = new Logger('Storage');

export function createStorage(env: Env, metrics?: Pick<MetricsService, 'instrumentFetch'>): StoragePort | null {
  const provider = resolveStorageProvider(env);
  if (provider === 'supabase') {
    logger.log(`Image uploads go to the Supabase bucket "${env.STORAGE_BUCKET}"`);
    return new SupabaseStorage({
      supabaseUrl: env.SUPABASE_URL!,
      serviceRoleKey: env.SUPABASE_SERVICE_ROLE_KEY!,
      bucket: env.STORAGE_BUCKET,
      ...(metrics ? { fetch: metrics.instrumentFetch('supabase_storage') } : {}),
    });
  }
  if (provider === 'local') {
    const apiBase = env.PUBLIC_API_URL ?? `http://localhost:${env.PORT}`;
    logger.warn(`STORAGE_PROVIDER=local: images are written to ${env.STORAGE_LOCAL_DIR} (development only)`);
    return new LocalStorage({
      directory: env.STORAGE_LOCAL_DIR,
      publicBaseUrl: `${apiBase}/v1/dev-uploads`,
      // Derived from the master key, so upload links need no extra secret and cannot be used for anything else
      secret: createHmac('sha256', Buffer.from(env.MASTER_KEY, 'base64')).update('local-upload-v1').digest(),
    });
  }
  logger.log('No image storage configured: POST /v1/stores/:id/uploads answers 503');
  return null;
}

/** What removes a deleted tenant's files; null when no storage is configured (there is nothing to remove). */
export function createTenantStorageEraser(env: Env, metrics?: Pick<MetricsService, 'instrumentFetch'>): TenantStorageEraser | null {
  const provider = resolveStorageProvider(env);
  if (provider === 'supabase') {
    const admin = new SupabaseStorageAdmin({
      supabaseUrl: env.SUPABASE_URL!,
      serviceRoleKey: env.SUPABASE_SERVICE_ROLE_KEY!,
      ...(metrics ? { fetch: metrics.instrumentFetch('supabase_storage') } : {}),
    });
    return new SupabaseTenantStorageEraser(admin, env.STORAGE_BUCKET);
  }
  if (provider === 'local') return new LocalTenantStorageEraser(env.STORAGE_LOCAL_DIR);
  return null;
}

@Global()
@Module({
  imports: [IdentityModule, TenancyModule],
  controllers: [StoreUploadsController, LocalUploadsController],
  providers: [
    {
      provide: STORAGE_PORT,
      inject: [ENV, MetricsService],
      useFactory: (env: Env, metrics: MetricsService): StoragePort | null => createStorage(env, metrics),
    },
    {
      provide: TENANT_STORAGE_ERASER,
      inject: [ENV, MetricsService],
      useFactory: (env: Env, metrics: MetricsService): TenantStorageEraser | null => createTenantStorageEraser(env, metrics),
    },
    {
      provide: IMAGE_REFERENCES,
      inject: [STORAGE_PORT],
      useFactory: (storage: StoragePort | null): ImageReferences => new StorageImageReferences(storage),
    },
    {
      provide: CreateStoreUpload,
      inject: [ENV, TENANT_TRANSACTION_RUNNER, STORE_REPOSITORY, STORAGE_PORT, RATE_LIMIT_STORE],
      useFactory: (env: Env, runner: TenantTransactionRunner, stores: StoreRepository, storage: StoragePort | null, limits: RateLimitStore) =>
        new CreateStoreUpload(
          runner,
          stores,
          storage,
          // Signing is cheap and the caller is an authenticated staff member: if the counter store is down, keep working
          new RateLimiter(limits, { name: 'uploads', limit: env.UPLOADS_PER_STORE_PER_MINUTE, windowMs: 60_000, onStoreError: 'open' }),
          env.UPLOAD_MAX_BYTES,
        ),
    },
  ],
  exports: [IMAGE_REFERENCES, STORAGE_PORT, TENANT_STORAGE_ERASER],
})
export class StorageModule {}
