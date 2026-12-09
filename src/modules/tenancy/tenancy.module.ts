import { Module } from '@nestjs/common';
import { IMAGE_REFERENCES, type ImageReferences } from '../../shared/application/image-references.port';
import {
  ENTITLEMENT_CHECKER,
  type EntitlementChecker,
} from '../../shared/application/entitlements.port';
import { TENANT_TRANSACTION_RUNNER, type TenantTransactionRunner } from '../../shared/application/tenant-transaction-runner.port';
import { AUDIT_LOGGER, type AuditLogger } from '../audit/application/audit';
import { IdentityModule } from '../identity/identity.module';
import { STORE_REPOSITORY, TENANT_REPOSITORY, type StoreRepository, type TenantRepository } from './application/ports';
import { GetAiAccess, SetAiAccess } from './application/ai-access';
import { CreateStore, GetStore, ListStores, UpdateStore } from './application/use-cases';
import { DrizzleStoreRepository, DrizzleTenantRepository } from './infrastructure/drizzle-repositories';
import { AiAccessController } from './infrastructure/ai-access.controller';
import { TenancyController } from './infrastructure/tenancy.controller';

@Module({
  imports: [IdentityModule],
  controllers: [TenancyController, AiAccessController],
  providers: [
    { provide: STORE_REPOSITORY, useClass: DrizzleStoreRepository },
    { provide: TENANT_REPOSITORY, useClass: DrizzleTenantRepository },
    {
      provide: GetAiAccess,
      inject: [TENANT_TRANSACTION_RUNNER, TENANT_REPOSITORY],
      useFactory: (runner: TenantTransactionRunner, tenants: TenantRepository) => new GetAiAccess(runner, tenants),
    },
    {
      provide: SetAiAccess,
      inject: [TENANT_TRANSACTION_RUNNER, TENANT_REPOSITORY, AUDIT_LOGGER],
      useFactory: (runner: TenantTransactionRunner, tenants: TenantRepository, audit: AuditLogger) => new SetAiAccess(runner, tenants, undefined, audit),
    },
    {
      provide: CreateStore,
      inject: [TENANT_TRANSACTION_RUNNER, STORE_REPOSITORY, ENTITLEMENT_CHECKER, AUDIT_LOGGER],
      useFactory: (runner: TenantTransactionRunner, stores: StoreRepository, entitlements: EntitlementChecker, audit: AuditLogger) =>
        new CreateStore(runner, stores, undefined, undefined, entitlements, audit),
    },
    {
      provide: UpdateStore,
      inject: [TENANT_TRANSACTION_RUNNER, STORE_REPOSITORY, IMAGE_REFERENCES, AUDIT_LOGGER],
      useFactory: (runner: TenantTransactionRunner, stores: StoreRepository, images: ImageReferences, audit: AuditLogger) => new UpdateStore(runner, stores, images, audit),
    },
    {
      provide: GetStore,
      inject: [TENANT_TRANSACTION_RUNNER, STORE_REPOSITORY],
      useFactory: (runner: TenantTransactionRunner, stores: StoreRepository) => new GetStore(runner, stores),
    },
    {
      provide: ListStores,
      inject: [TENANT_TRANSACTION_RUNNER, STORE_REPOSITORY],
      useFactory: (runner: TenantTransactionRunner, stores: StoreRepository) => new ListStores(runner, stores),
    },
  ],
  exports: [STORE_REPOSITORY, ListStores, GetStore, UpdateStore],
})
export class TenancyModule {}
