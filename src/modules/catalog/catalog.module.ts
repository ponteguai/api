import { Module } from '@nestjs/common';
import { IMAGE_REFERENCES, type ImageReferences } from '../../shared/application/image-references.port';
import { TENANT_TRANSACTION_RUNNER, type TenantTransactionRunner } from '../../shared/application/tenant-transaction-runner.port';
import { IdentityModule } from '../identity/identity.module';
import { AUDIT_LOGGER, type AuditLogger } from '../audit/application/audit';
import { PRODUCT_REPOSITORY, type ProductRepository } from './application/ports';
import { CreateProduct, GetCatalogFacets, GetProduct, ListProducts, UpdateProduct } from './application/use-cases';
import { CatalogController } from './infrastructure/catalog.controller';
import { DrizzleProductRepository } from './infrastructure/drizzle-product.repository';

@Module({
  imports: [IdentityModule],
  controllers: [CatalogController],
  providers: [
    { provide: PRODUCT_REPOSITORY, useClass: DrizzleProductRepository },
    {
      provide: CreateProduct,
      inject: [TENANT_TRANSACTION_RUNNER, PRODUCT_REPOSITORY, IMAGE_REFERENCES, AUDIT_LOGGER],
      useFactory: (runner: TenantTransactionRunner, products: ProductRepository, images: ImageReferences, audit: AuditLogger) =>
        new CreateProduct(runner, products, undefined, undefined, images, audit),
    },
    {
      provide: ListProducts,
      inject: [TENANT_TRANSACTION_RUNNER, PRODUCT_REPOSITORY],
      useFactory: (runner: TenantTransactionRunner, products: ProductRepository) => new ListProducts(runner, products),
    },
    {
      provide: GetProduct,
      inject: [TENANT_TRANSACTION_RUNNER, PRODUCT_REPOSITORY],
      useFactory: (runner: TenantTransactionRunner, products: ProductRepository) => new GetProduct(runner, products),
    },
    {
      provide: UpdateProduct,
      inject: [TENANT_TRANSACTION_RUNNER, PRODUCT_REPOSITORY, IMAGE_REFERENCES, AUDIT_LOGGER],
      useFactory: (runner: TenantTransactionRunner, products: ProductRepository, images: ImageReferences, audit: AuditLogger) =>
        new UpdateProduct(runner, products, images, audit),
    },
    {
      provide: GetCatalogFacets,
      inject: [TENANT_TRANSACTION_RUNNER, PRODUCT_REPOSITORY],
      useFactory: (runner: TenantTransactionRunner, products: ProductRepository) => new GetCatalogFacets(runner, products),
    },
  ],
  exports: [CreateProduct, ListProducts, GetProduct, UpdateProduct, GetCatalogFacets],
})
export class CatalogModule {}
