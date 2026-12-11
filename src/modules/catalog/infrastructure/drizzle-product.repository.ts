import { Inject, Injectable } from '@nestjs/common';
import { and, asc, count, eq, sql } from 'drizzle-orm';
import { ConflictError } from '../../../shared/domain/errors';
import { isUniqueViolation } from '../../../shared/infrastructure/persistence/pg-errors';
import { productFacets, productMatches } from '../../../shared/infrastructure/persistence/product-catalog-sql';
import * as schema from '../../../shared/infrastructure/persistence/schema';
import { TenantDatabase } from '../../../shared/infrastructure/persistence/tenant-database';
import type { ProductCountFilter, ProductFilter, ProductRepository } from '../application/ports';
import type { CatalogFacets, Product } from '../domain/product';

@Injectable()
export class DrizzleProductRepository implements ProductRepository {
  constructor(@Inject(TenantDatabase) private readonly db: TenantDatabase) {}

  async insert(product: Product): Promise<void> {
    try {
      await this.db.tx.insert(schema.products).values({ ...product });
    } catch (error) {
      if (isUniqueViolation(error)) throw new ConflictError(`sku "${product.sku}" already exists`);
      throw error;
    }
  }

  async update(product: Product): Promise<void> {
    try {
      await this.db.tx
        .update(schema.products)
        .set({
          sku: product.sku,
          name: product.name,
          description: product.description,
          brand: product.brand,
          tags: product.tags,
          retailPriceCents: product.retailPriceCents,
          wholesalePriceCents: product.wholesalePriceCents,
          imageUrls: product.imageUrls,
          active: product.active,
        })
        .where(eq(schema.products.id, product.id));
    } catch (error) {
      if (isUniqueViolation(error)) throw new ConflictError(`sku "${product.sku}" already exists`);
      throw error;
    }
  }

  async findById(id: string): Promise<Product | null> {
    const [row] = await this.db.tx.select().from(schema.products).where(eq(schema.products.id, id));
    return row ?? null;
  }

  async list({ limit, offset, ...filter }: ProductFilter): Promise<Product[]> {
    return this.db.tx
      .select()
      .from(schema.products)
      .where(this.matching(filter))
      .orderBy(asc(schema.products.name), asc(schema.products.id))
      .limit(limit)
      .offset(offset);
  }

  async count(filter: ProductCountFilter): Promise<number> {
    const [row] = await this.db.tx.select({ total: count() }).from(schema.products).where(this.matching(filter));
    return row?.total ?? 0;
  }

  facets(): Promise<CatalogFacets> {
    return productFacets(this.db.tx, sql`products p`, sql`true`);
  }

  private matching({ active, ...match }: ProductCountFilter) {
    return and(
      productMatches(match, { searchSku: true }),
      active === undefined ? undefined : eq(schema.products.active, active),
    );
  }
}
