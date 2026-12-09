import { Inject, Injectable } from '@nestjs/common';
import { isNotNull } from 'drizzle-orm';
import * as schema from '../../../shared/infrastructure/persistence/schema';
import { TenantDatabase } from '../../../shared/infrastructure/persistence/tenant-database';
import type { StoragePort } from '../application/ports';

/** Every storage key that a product image or a store logo points at, across all tenants (system scope, read only). */
@Injectable()
export class DrizzleReferencedImageReader {
  constructor(@Inject(TenantDatabase) private readonly db: TenantDatabase) {}

  async keys(storage: Pick<StoragePort, 'keyFromPublicUrl'>): Promise<Set<string>> {
    const urls = await this.db.runAsSystem(async () => {
      const products = await this.db.tx.select({ urls: schema.products.imageUrls }).from(schema.products);
      const stores = await this.db.tx.select({ logo: schema.stores.logoUrl }).from(schema.stores).where(isNotNull(schema.stores.logoUrl));
      return [...products.flatMap((row) => row.urls), ...stores.flatMap((row) => (row.logo ? [row.logo] : []))];
    });
    const keys = new Set<string>();
    for (const url of urls) {
      const key = storage.keyFromPublicUrl(url);
      if (key !== null) keys.add(key);
    }
    return keys;
  }
}
