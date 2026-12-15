import { Inject, Injectable } from '@nestjs/common';
import { and, asc, eq, inArray } from 'drizzle-orm';
import { ConflictError } from '../../../shared/domain/errors';
import { isUniqueViolation } from '../../../shared/infrastructure/persistence/pg-errors';
import * as schema from '../../../shared/infrastructure/persistence/schema';
import { TenantDatabase } from '../../../shared/infrastructure/persistence/tenant-database';
import type { CredentialMode, PaymentsMode } from '../../payments/domain/gateway-credentials';
import type { StoreRepository, TenantRepository } from '../application/ports';
import type { Store, StoreStatus, Tenant } from '../domain/tenancy';

const toStore = (row: typeof schema.stores.$inferSelect): Store => ({ ...row, status: row.status as StoreStatus });

@Injectable()
export class DrizzleTenantRepository implements TenantRepository {
  constructor(@Inject(TenantDatabase) private readonly db: TenantDatabase) {}

  async insert(tenant: Tenant): Promise<void> {
    await this.db.tx.insert(schema.tenants).values({ id: tenant.id, name: tenant.name, createdAt: tenant.createdAt });
  }

  async findName(id: string): Promise<string | null> {
    const [row] = await this.db.tx.select({ name: schema.tenants.name }).from(schema.tenants).where(eq(schema.tenants.id, id));
    return row?.name ?? null;
  }

  async findAiAccess(id: string): Promise<{ enabled: boolean; updatedAt: Date | null } | null> {
    const [row] = await this.db.tx
      .select({ enabled: schema.tenants.aiAccessEnabled, updatedAt: schema.tenants.aiAccessUpdatedAt })
      .from(schema.tenants)
      .where(eq(schema.tenants.id, id));
    return row ?? null;
  }

  async setAiAccess(id: string, enabled: boolean, now: Date): Promise<void> {
    await this.db.tx.update(schema.tenants).set({ aiAccessEnabled: enabled, aiAccessUpdatedAt: now }).where(eq(schema.tenants.id, id));
  }
}

@Injectable()
export class DrizzleStoreRepository implements StoreRepository {
  constructor(@Inject(TenantDatabase) private readonly db: TenantDatabase) {}

  async insert(store: Store): Promise<void> {
    const { tx } = this.db;
    try {
      await tx.insert(schema.stores).values({ ...store });
      await tx.insert(schema.storeSlugs).values({ slug: store.slug, tenantId: store.tenantId, storeId: store.id });
    } catch (error) {
      if (isUniqueViolation(error)) throw new ConflictError(`slug "${store.slug}" is already in use`);
      throw error;
    }
  }

  async list(): Promise<Store[]> {
    const rows = await this.db.tx.select().from(schema.stores).orderBy(asc(schema.stores.name));
    return rows.map(toStore);
  }

  async findById(id: string): Promise<Store | null> {
    const [row] = await this.db.tx.select().from(schema.stores).where(eq(schema.stores.id, id));
    return row ? toStore(row) : null;
  }

  async paymentsModes(storeIds: readonly string[]): Promise<Map<string, PaymentsMode>> {
    const modes = new Map<string, PaymentsMode>(storeIds.map((id) => [id, 'none']));
    if (storeIds.length === 0) return modes;
    const rows = await this.db.tx
      .select({ storeId: schema.paymentCredentials.storeId, mode: schema.paymentCredentials.mode })
      .from(schema.paymentCredentials)
      .where(and(inArray(schema.paymentCredentials.storeId, [...storeIds]), eq(schema.paymentCredentials.provider, 'pagarme')));
    for (const row of rows) modes.set(row.storeId, row.mode as CredentialMode);
    return modes;
  }

  async hasDomains(storeId: string): Promise<boolean> {
    const rows = await this.db.tx.select({ id: schema.storeDomains.id }).from(schema.storeDomains).where(eq(schema.storeDomains.storeId, storeId)).limit(1);
    return rows.length > 0;
  }

  async update(store: Store): Promise<void> {
    const { tx } = this.db;
    const previous = await this.findById(store.id);
    try {
      await tx
        .update(schema.stores)
        .set({
          name: store.name,
          slug: store.slug,
          status: store.status,
          description: store.description,
          logoUrl: store.logoUrl,
          primaryColor: store.primaryColor,
          contactEmail: store.contactEmail,
          contactPhone: store.contactPhone,
          externalFrontendUrl: store.externalFrontendUrl,
          allowedOrigins: store.allowedOrigins,
          notifyBuyersOnShipment: store.notifyBuyersOnShipment,
          notifyBuyersOnRefund: store.notifyBuyersOnRefund,
          notifyBuyersWhatsappOnOrder: store.notifyBuyersWhatsappOnOrder,
          notifyBuyersWhatsappOnShipment: store.notifyBuyersWhatsappOnShipment,
          notifyBuyersWhatsappOnRefund: store.notifyBuyersWhatsappOnRefund,
          notifyBuyersWhatsappOnUnpaid: store.notifyBuyersWhatsappOnUnpaid,
          handoffAlertPhone: store.handoffAlertPhone,
          notifyBuyersReviewEmail: store.notifyBuyersReviewEmail,
          notifyBuyersReviewWhatsapp: store.notifyBuyersReviewWhatsapp,
          banners: store.banners,
        })
        .where(eq(schema.stores.id, store.id));

      if (previous && previous.slug !== store.slug) {
        await tx
          .update(schema.storeSlugs)
          .set({ isCurrent: false })
          .where(and(eq(schema.storeSlugs.storeId, store.id), eq(schema.storeSlugs.isCurrent, true)));
        // Going back to one of the store's own former slugs reuses it; any other slug must be free everywhere
        const reused = await tx
          .update(schema.storeSlugs)
          .set({ isCurrent: true })
          .where(and(eq(schema.storeSlugs.slug, store.slug), eq(schema.storeSlugs.storeId, store.id)))
          .returning({ slug: schema.storeSlugs.slug });
        if (reused.length === 0) {
          await tx.insert(schema.storeSlugs).values({ slug: store.slug, tenantId: store.tenantId, storeId: store.id });
        }
      }
    } catch (error) {
      if (isUniqueViolation(error)) throw new ConflictError(`slug "${store.slug}" is already in use`);
      throw error;
    }
  }
}
