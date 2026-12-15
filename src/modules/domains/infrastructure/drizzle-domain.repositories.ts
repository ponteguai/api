import { Inject, Injectable } from '@nestjs/common';
import { and, asc, eq, sql } from 'drizzle-orm';
import { ConflictError, NotFoundError } from '../../../shared/domain/errors';
import { isForeignKeyViolation, isUniqueViolation } from '../../../shared/infrastructure/persistence/pg-errors';
import * as schema from '../../../shared/infrastructure/persistence/schema';
import { TenantDatabase } from '../../../shared/infrastructure/persistence/tenant-database';
import type { ResolvedStore, StoreDomainRepository, StorefrontDirectory } from '../application/ports';
import type { DnsInstruction, DomainProviderName, DomainStatus, StoreDomain } from '../domain/store-domain';
import type { CredentialMode, PaymentsMode } from '../../payments/domain/gateway-credentials';

const toDomain = (row: typeof schema.storeDomains.$inferSelect): StoreDomain => {
  const { dnsRecords, lastError, ...rest } = row;
  return {
    ...rest,
    status: row.status as DomainStatus,
    provider: row.provider as DomainProviderName,
    statusReason: lastError,
    dnsInstructions: dnsRecords as DnsInstruction[],
  };
};

const toRow = (domain: StoreDomain): typeof schema.storeDomains.$inferInsert => {
  const { dnsInstructions, statusReason, ...rest } = domain;
  return { ...rest, dnsRecords: dnsInstructions, lastError: statusReason };
};

@Injectable()
export class DrizzleStoreDomainRepository implements StoreDomainRepository {
  constructor(@Inject(TenantDatabase) private readonly db: TenantDatabase) {}

  async insert(domain: StoreDomain): Promise<void> {
    try {
      await this.db.tx.insert(schema.storeDomains).values(toRow(domain));
    } catch (error) {
      if (isUniqueViolation(error)) throw new ConflictError(`hostname "${domain.hostname}" is already in use`);
      if (isForeignKeyViolation(error)) throw new NotFoundError('Store', domain.storeId);
      throw error;
    }
  }

  async update(domain: StoreDomain): Promise<void> {
    await this.db.tx
      .update(schema.storeDomains)
      .set({
        status: domain.status,
        provider: domain.provider,
        providerId: domain.providerId,
        dnsRecords: domain.dnsInstructions,
        lastError: domain.statusReason,
        verifiedAt: domain.verifiedAt,
        updatedAt: domain.updatedAt,
      })
      .where(eq(schema.storeDomains.id, domain.id));
  }

  async findById(storeId: string, id: string): Promise<StoreDomain | null> {
    const [row] = await this.db.tx
      .select()
      .from(schema.storeDomains)
      .where(and(eq(schema.storeDomains.id, id), eq(schema.storeDomains.storeId, storeId)));
    return row ? toDomain(row) : null;
  }

  async listForStore(storeId: string): Promise<StoreDomain[]> {
    const rows = await this.db.tx
      .select()
      .from(schema.storeDomains)
      .where(eq(schema.storeDomains.storeId, storeId))
      .orderBy(asc(schema.storeDomains.createdAt));
    return rows.map(toDomain);
  }

  async externalFrontendUrl(storeId: string): Promise<string | null> {
    const [row] = await this.db.tx.select({ url: schema.stores.externalFrontendUrl }).from(schema.stores).where(eq(schema.stores.id, storeId));
    return row?.url ?? null;
  }

  async delete(id: string): Promise<void> {
    await this.db.tx.delete(schema.storeDomains).where(eq(schema.storeDomains.id, id));
  }
}

@Injectable()
export class DrizzleStorefrontDirectory implements StorefrontDirectory {
  constructor(@Inject(TenantDatabase) private readonly db: TenantDatabase) {}

  async findByHostname(hostname: string): Promise<ResolvedStore | null> {
    const [row] = await this.db.tx
      .select({ store: schema.stores, tenantStatus: schema.tenants.status })
      .from(schema.storeDomains)
      .innerJoin(schema.stores, eq(schema.stores.id, schema.storeDomains.storeId))
      .innerJoin(schema.tenants, eq(schema.tenants.id, schema.stores.tenantId))
      .where(and(eq(schema.storeDomains.hostname, hostname), eq(schema.storeDomains.status, 'active')));
    return row ? this.toResolved(row.store, hostname, row.tenantStatus) : null;
  }

  async findBySlug(slug: string): Promise<(ResolvedStore & { matchedSlug: string }) | null> {
    const [row] = await this.db.tx
      .select({ store: schema.stores, tenantStatus: schema.tenants.status })
      .from(schema.storeSlugs)
      .innerJoin(schema.stores, eq(schema.stores.id, schema.storeSlugs.storeId))
      .innerJoin(schema.tenants, eq(schema.tenants.id, schema.stores.tenantId))
      .where(eq(schema.storeSlugs.slug, slug));
    if (!row) return null;

    const [domain] = await this.db.tx
      .select({ hostname: schema.storeDomains.hostname })
      .from(schema.storeDomains)
      .where(and(eq(schema.storeDomains.storeId, row.store.id), eq(schema.storeDomains.status, 'active')))
      .orderBy(asc(schema.storeDomains.verifiedAt))
      .limit(1);
    const [credentials] = await this.db.tx
      .select({ mode: schema.paymentCredentials.mode })
      .from(schema.paymentCredentials)
      .where(and(eq(schema.paymentCredentials.storeId, row.store.id), eq(schema.paymentCredentials.provider, 'pagarme')));
    const paymentsMode: PaymentsMode = credentials ? (credentials.mode as CredentialMode) : 'none';
    return { ...this.toResolved(row.store, domain?.hostname ?? null, row.tenantStatus), paymentsMode, matchedSlug: slug };
  }

  async findByAllowedOrigin(origin: string): Promise<ResolvedStore | null> {
    const [row] = await this.db.tx
      .select({ store: schema.stores, tenantStatus: schema.tenants.status })
      .from(schema.stores)
      .innerJoin(schema.tenants, eq(schema.tenants.id, schema.stores.tenantId))
      .where(sql`(${schema.stores.externalFrontendUrl} = ${origin} or ${origin} = any(${schema.stores.allowedOrigins}))`)
      .limit(1);
    return row ? this.toResolved(row.store, null, row.tenantStatus) : null;
  }

  /** A store is served only while both the store and its tenant are active (a suspended tenant disappears from the public side). */
  private toResolved(store: typeof schema.stores.$inferSelect, customHostname: string | null, tenantStatus: string): ResolvedStore {
    return {
      tenantId: store.tenantId,
      storeId: store.id,
      slug: store.slug,
      name: store.name,
      status: store.status === 'suspended' || tenantStatus === 'suspended' ? 'suspended' : 'active',
      customHostname,
      theme: store.theme,
      settings: {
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
      },
    };
  }
}
