import { randomUUID } from 'node:crypto';
import { NO_OWN_IMAGES, type ImageReferences } from '../../../shared/application/image-references.port';
import type { TenantTransactionRunner } from '../../../shared/application/tenant-transaction-runner.port';
import { NotFoundError } from '../../../shared/domain/errors';
import type { Page } from '../../../shared/domain/pagination';
import { assertUuid } from '../../../shared/domain/validation';
import { applyProductUpdate, newProduct, parseCatalogFilter, parseImageUrls, type CatalogFacets, type NewProductInput, type Product, type ProductUpdateInput } from '../domain/product';
import { NO_AUDIT, type AuditLogger } from '../../audit/application/audit';
import { AUDIT_ACTIONS, createdFields, fieldChanges } from '../../audit/domain/audit';
import type { ProductRepository } from './ports';

const PRODUCT_FIELDS = ['sku', 'name', 'description', 'brand', 'tags', 'retailPriceCents', 'wholesalePriceCents', 'active', 'imageUrls'] as const;

export class CreateProduct {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly products: ProductRepository,
    private readonly newId: () => string = randomUUID,
    private readonly now: () => Date = () => new Date(),
    private readonly images: ImageReferences = NO_OWN_IMAGES,
    private readonly audit: AuditLogger = NO_AUDIT,
  ) {}

  async execute(tenantId: string, input: Omit<NewProductInput, 'id' | 'tenantId'>): Promise<Product> {
    const product = newProduct({ ...input, id: this.newId(), tenantId }, this.now(), { isOwnUrl: (url) => this.images.owns(url) });
    // Before the transaction: checking the uploaded objects is a network call
    await this.images.assertUsable(tenantId, product.imageUrls);
    return this.runner.run(tenantId, async () => {
      await this.products.insert(product);
      await this.audit.record({
        tenantId,
        action: AUDIT_ACTIONS.productCreated,
        entityType: 'product',
        entityId: product.id,
        summary: `Product "${product.name}" (${product.sku}) created`,
        changes: createdFields(product, PRODUCT_FIELDS),
      });
      return product;
    });
  }
}

const MAX_PAGE_SIZE = 100;

export class ListProducts {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly products: ProductRepository,
  ) {}

  execute(
    tenantId: string,
    page: { limit?: number; offset?: number; q?: string; active?: boolean; brand?: string; tag?: string | string[] } = {},
  ): Promise<Page<Product>> {
    const limit = Math.min(Math.max(page.limit ?? 50, 1), MAX_PAGE_SIZE);
    const offset = Math.max(page.offset ?? 0, 0);
    const search = page.q?.trim().slice(0, 100) || undefined;
    const filter = { search, active: page.active, ...parseCatalogFilter({ brand: page.brand, tags: page.tag }) };
    return this.runner.run(tenantId, async () => ({
      items: await this.products.list({ limit, offset, ...filter }),
      total: await this.products.count(filter),
    }));
  }
}

/** Brands and tags already used in the catalog: suggestions for the product form and filters. */
export class GetCatalogFacets {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly products: ProductRepository,
  ) {}

  execute(tenantId: string): Promise<CatalogFacets> {
    return this.runner.run(tenantId, () => this.products.facets());
  }
}

export class GetProduct {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly products: ProductRepository,
  ) {}

  async execute(tenantId: string, productId: string): Promise<Product> {
    assertUuid(productId, 'productId');
    const product = await this.runner.run(tenantId, () => this.products.findById(productId));
    if (!product) throw new NotFoundError('Product', productId);
    return product;
  }
}

/**
 * Prices and names are copied into orders when they are placed, so editing a product never changes past orders.
 * Deactivating (`active: false`) hides it from every store without deleting history.
 */
export class UpdateProduct {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly products: ProductRepository,
    private readonly images: ImageReferences = NO_OWN_IMAGES,
    private readonly audit: AuditLogger = NO_AUDIT,
  ) {}

  async execute(tenantId: string, productId: string, input: ProductUpdateInput): Promise<Product> {
    assertUuid(productId, 'productId');
    const options = { isOwnUrl: (url: string) => this.images.owns(url) };
    if (input.imageUrls !== undefined) {
      // Only images that are new to the product are checked against the storage (a deleted old image must not block edits)
      const requested = parseImageUrls(input.imageUrls, options.isOwnUrl);
      const current = await this.runner.run(tenantId, async () => (await this.products.findById(productId))?.imageUrls ?? []);
      await this.images.assertUsable(tenantId, requested.filter((url) => !current.includes(url)));
    }
    return this.runner.run(tenantId, async () => {
      const product = await this.products.findById(productId);
      if (!product) throw new NotFoundError('Product', productId);
      const updated = applyProductUpdate(product, input, options);
      await this.products.update(updated);
      await this.audit.record({
        tenantId,
        action: AUDIT_ACTIONS.productUpdated,
        entityType: 'product',
        entityId: product.id,
        summary: `Product "${updated.name}" (${updated.sku}) updated`,
        changes: fieldChanges(product, updated, PRODUCT_FIELDS),
      });
      return updated;
    });
  }
}
