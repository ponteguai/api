import { Inject, Injectable } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import * as schema from '../../../shared/infrastructure/persistence/schema';
import { TenantDatabase } from '../../../shared/infrastructure/persistence/tenant-database';
import type { StoreForDesign, ThemeRepository } from '../application/ports';
import type { StoreTheme } from '../domain/theme';

@Injectable()
export class DrizzleThemeRepository implements ThemeRepository {
  constructor(@Inject(TenantDatabase) private readonly db: TenantDatabase) {}

  async find(storeId: string): Promise<StoreForDesign | null> {
    const [row] = await this.db.tx
      .select({
        id: schema.stores.id,
        slug: schema.stores.slug,
        name: schema.stores.name,
        description: schema.stores.description,
        primaryColor: schema.stores.primaryColor,
        theme: schema.stores.theme,
      })
      .from(schema.stores)
      .where(eq(schema.stores.id, storeId));
    return row ?? null;
  }

  async save(storeId: string, theme: StoreTheme | null): Promise<void> {
    await this.db.tx.update(schema.stores).set({ theme }).where(eq(schema.stores.id, storeId));
  }
}
