import { Inject, Injectable } from '@nestjs/common';
import { and, asc, count, eq, inArray, sql } from 'drizzle-orm';
import { NotFoundError } from '../../../shared/domain/errors';
import { isForeignKeyViolation } from '../../../shared/infrastructure/persistence/pg-errors';
import { productFacets, productMatches } from '../../../shared/infrastructure/persistence/product-catalog-sql';
import * as schema from '../../../shared/infrastructure/persistence/schema';
import { TenantDatabase } from '../../../shared/infrastructure/persistence/tenant-database';
import type { CatalogFacets } from '../../catalog/domain/product';
import type { AdminStoreProduct, OrderAccessRepository, PublishedFilter, StoreCatalogRepository, StoreProductRecord } from '../application/ports';
import type { CatalogEntry } from '../domain/cart';

const effectivePrice = sql<number>`coalesce(${schema.storeProducts.priceCents}, ${schema.products.retailPriceCents})`.mapWith(Number);

const entryColumns = {
  productId: schema.products.id,
  sku: schema.products.sku,
  name: schema.products.name,
  description: schema.products.description,
  brand: schema.products.brand,
  tags: schema.products.tags,
  imageUrls: schema.products.imageUrls,
  priceCents: effectivePrice,
};

@Injectable()
export class DrizzleStoreCatalogRepository implements StoreCatalogRepository {
  constructor(@Inject(TenantDatabase) private readonly db: TenantDatabase) {}

  async listPublished(storeId: string, { limit, offset, ...filter }: PublishedFilter & { limit: number; offset: number }): Promise<CatalogEntry[]> {
    return this.db.tx
      .select(entryColumns)
      .from(schema.storeProducts)
      .innerJoin(schema.products, eq(schema.products.id, schema.storeProducts.productId))
      .where(this.published(storeId, filter))
      .orderBy(asc(schema.storeProducts.position), asc(schema.products.name), asc(schema.products.id))
      .limit(limit)
      .offset(offset);
  }

  async countPublished(storeId: string, filter: PublishedFilter): Promise<number> {
    const [row] = await this.db.tx
      .select({ total: count() })
      .from(schema.storeProducts)
      .innerJoin(schema.products, eq(schema.products.id, schema.storeProducts.productId))
      .where(this.published(storeId, filter));
    return row?.total ?? 0;
  }

  facetsPublished(storeId: string): Promise<CatalogFacets> {
    return productFacets(
      this.db.tx,
      sql`store_products sp join products p on p.id = sp.product_id`,
      sql`sp.store_id = ${storeId}::uuid and sp.visible and p.active`,
    );
  }

  private published(storeId: string, filter: PublishedFilter) {
    return and(
      eq(schema.storeProducts.storeId, storeId),
      eq(schema.storeProducts.visible, true),
      eq(schema.products.active, true),
      productMatches(filter, { searchSku: false }),
    );
  }

  async findPublished(storeId: string, productIds: string[]): Promise<CatalogEntry[]> {
    if (productIds.length === 0) return [];
    return this.db.tx
      .select(entryColumns)
      .from(schema.storeProducts)
      .innerJoin(schema.products, eq(schema.products.id, schema.storeProducts.productId))
      .where(
        and(
          eq(schema.storeProducts.storeId, storeId),
          eq(schema.storeProducts.visible, true),
          eq(schema.products.active, true),
          inArray(schema.products.id, productIds),
        ),
      );
  }

  async find(storeId: string, productId: string): Promise<StoreProductRecord | null> {
    const [row] = await this.db.tx
      .select()
      .from(schema.storeProducts)
      .where(and(eq(schema.storeProducts.storeId, storeId), eq(schema.storeProducts.productId, productId)));
    return row
      ? { tenantId: row.tenantId, storeId: row.storeId, productId: row.productId, priceCents: row.priceCents, position: row.position, visible: row.visible, now: row.updatedAt }
      : null;
  }

  async upsert(record: StoreProductRecord): Promise<void> {
    const mutable = { priceCents: record.priceCents, position: record.position, visible: record.visible, updatedAt: record.now };
    try {
      await this.db.tx
        .insert(schema.storeProducts)
        .values({ tenantId: record.tenantId, storeId: record.storeId, productId: record.productId, createdAt: record.now, ...mutable })
        .onConflictDoUpdate({ target: [schema.storeProducts.storeId, schema.storeProducts.productId], set: mutable });
    } catch (error) {
      if (isForeignKeyViolation(error)) throw new NotFoundError('Store or product');
      throw error;
    }
  }

  async remove(storeId: string, productId: string): Promise<boolean> {
    const rows = await this.db.tx
      .delete(schema.storeProducts)
      .where(and(eq(schema.storeProducts.storeId, storeId), eq(schema.storeProducts.productId, productId)))
      .returning({ id: schema.storeProducts.id });
    return rows.length > 0;
  }

  async listForStore(storeId: string): Promise<AdminStoreProduct[]> {
    return this.db.tx
      .select({
        productId: schema.products.id,
        sku: schema.products.sku,
        name: schema.products.name,
        productActive: schema.products.active,
        visible: schema.storeProducts.visible,
        priceCents: schema.storeProducts.priceCents,
        effectivePriceCents: effectivePrice,
        position: schema.storeProducts.position,
      })
      .from(schema.storeProducts)
      .innerJoin(schema.products, eq(schema.products.id, schema.storeProducts.productId))
      .where(eq(schema.storeProducts.storeId, storeId))
      .orderBy(asc(schema.storeProducts.position), asc(schema.products.name), asc(schema.products.id));
  }
}

@Injectable()
export class DrizzleOrderAccessRepository implements OrderAccessRepository {
  constructor(@Inject(TenantDatabase) private readonly db: TenantDatabase) {}

  async setTokenHash(orderId: string, tokenHash: string): Promise<void> {
    await this.db.tx.update(schema.orders).set({ publicTokenHash: tokenHash }).where(eq(schema.orders.id, orderId));
  }

  async findByTokenHash(tokenHash: string): Promise<{ orderId: string; tenantId: string } | null> {
    const [row] = await this.db.tx
      .select({ orderId: schema.orders.id, tenantId: schema.orders.tenantId })
      .from(schema.orders)
      .innerJoin(schema.tenants, eq(schema.tenants.id, schema.orders.tenantId))
      // The order page of a suspended tenant is "not found", like the rest of its public side
      .where(and(eq(schema.orders.publicTokenHash, tokenHash), eq(schema.tenants.status, 'active')));
    return row ?? null;
  }

  async lockCheckout(storeId: string, key: string): Promise<void> {
    await this.db.tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`${storeId}:${key}`}, 0))`);
  }

  async findCheckout(storeId: string, key: string): Promise<{ orderId: string; tokenCiphertext: string } | null> {
    const [row] = await this.db.tx
      .select({ orderId: schema.checkoutRequests.orderId, tokenCiphertext: schema.checkoutRequests.tokenCiphertext })
      .from(schema.checkoutRequests)
      .where(and(eq(schema.checkoutRequests.storeId, storeId), eq(schema.checkoutRequests.idempotencyKey, key)));
    return row ?? null;
  }

  async insertCheckout(record: { tenantId: string; storeId: string; key: string; orderId: string; tokenCiphertext: string; now: Date }): Promise<void> {
    await this.db.tx.insert(schema.checkoutRequests).values({
      tenantId: record.tenantId,
      storeId: record.storeId,
      idempotencyKey: record.key,
      orderId: record.orderId,
      tokenCiphertext: record.tokenCiphertext,
      createdAt: record.now,
    });
  }
}
