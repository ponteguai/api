import { Inject, Injectable } from '@nestjs/common';
import { and, asc, count, eq, ilike, or } from 'drizzle-orm';
import { ConflictError } from '../../../shared/domain/errors';
import { isUniqueViolation } from '../../../shared/infrastructure/persistence/pg-errors';
import * as schema from '../../../shared/infrastructure/persistence/schema';
import { TenantDatabase } from '../../../shared/infrastructure/persistence/tenant-database';
import type { ProductFilter, ProductRepository } from '../application/ports';
import type { Product } from '../domain/product';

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

  async list({ limit, offset, search, active }: ProductFilter): Promise<Product[]> {
    return this.db.tx
      .select()
      .from(schema.products)
      .where(this.matching({ search, active }))
      .orderBy(asc(schema.products.name), asc(schema.products.id))
      .limit(limit)
      .offset(offset);
  }

  async count(filter: Pick<ProductFilter, 'search' | 'active'>): Promise<number> {
    const [row] = await this.db.tx.select({ total: count() }).from(schema.products).where(this.matching(filter));
    return row?.total ?? 0;
  }

  private matching({ search, active }: Pick<ProductFilter, 'search' | 'active'>) {
    const escaped = search?.replace(/[\\%_]/g, '\\$&');
    return and(
      escaped ? or(ilike(schema.products.name, `%${escaped}%`), ilike(schema.products.sku, `%${escaped}%`)) : undefined,
      active === undefined ? undefined : eq(schema.products.active, active),
    );
  }
}
