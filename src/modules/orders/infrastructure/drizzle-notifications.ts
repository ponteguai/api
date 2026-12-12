import { Inject, Injectable } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { externalFrontendUrl } from '../../../shared/domain/external-frontend';
import * as schema from '../../../shared/infrastructure/persistence/schema';
import { TenantDatabase } from '../../../shared/infrastructure/persistence/tenant-database';
import type {
  LedgerKind,
  LedgerOutcome,
  NotificationLedger,
  ShipmentNotificationContext,
  ShipmentNotificationReader,
} from '../application/shipment-notifications';

const KIND: LedgerKind = 'shipment_status';

@Injectable()
export class DrizzleShipmentNotificationReader implements ShipmentNotificationReader {
  constructor(@Inject(TenantDatabase) private readonly db: TenantDatabase) {}

  async find(orderId: string): Promise<ShipmentNotificationContext | null> {
    const [row] = await this.db.tx
      .select({
        orderId: schema.orders.id,
        buyerName: schema.customers.name,
        buyerEmail: schema.customers.email,
        storeName: schema.stores.name,
        storeContactEmail: schema.stores.contactEmail,
        allowedOrigins: schema.stores.allowedOrigins,
        storeId: schema.stores.id,
        buyerPhone: schema.customers.phone,
        notifyWhatsapp: schema.stores.notifyBuyersWhatsappOnShipment,
        notifyBuyers: schema.stores.notifyBuyersOnShipment,
        isTest: schema.orders.isTest,
      })
      .from(schema.orders)
      .innerJoin(schema.customers, eq(schema.customers.id, schema.orders.customerId))
      .innerJoin(schema.stores, eq(schema.stores.id, schema.orders.storeId))
      .innerJoin(schema.tenants, eq(schema.tenants.id, schema.orders.tenantId))
      // A suspended tenant sends no e-mail at all
      .where(and(eq(schema.orders.id, orderId), eq(schema.tenants.status, 'active')));
    if (!row) return null;
    return {
      reference: row.orderId.slice(0, 8).toUpperCase(),
      buyerName: row.buyerName,
      buyerEmail: row.buyerEmail,
      storeName: row.storeName,
      storeContactEmail: row.storeContactEmail,
      storeUrl: externalFrontendUrl(row.allowedOrigins),
      storeId: row.storeId,
      buyerPhone: row.buyerPhone,
      notifyWhatsapp: row.notifyWhatsapp,
      notifyBuyers: row.notifyBuyers,
      isTest: row.isTest,
    };
  }
}

@Injectable()
export class DrizzleNotificationLedger implements NotificationLedger {
  constructor(@Inject(TenantDatabase) private readonly db: TenantDatabase) {}

  async claim({ tenantId, subjectId, event, kind = KIND }: { tenantId: string; subjectId: string; event: string; kind?: LedgerKind }): Promise<boolean> {
    const rows = await this.db.tx
      .insert(schema.notificationLedger)
      .values({ tenantId, kind, subjectId, event })
      .onConflictDoNothing()
      .returning({ id: schema.notificationLedger.id });
    return rows.length > 0;
  }

  async settle({ subjectId, event, kind = KIND }: { subjectId: string; event: string; kind?: LedgerKind }, outcome: LedgerOutcome): Promise<void> {
    await this.db.tx
      .update(schema.notificationLedger)
      .set({ outcome, updatedAt: new Date() })
      .where(and(eq(schema.notificationLedger.kind, kind), eq(schema.notificationLedger.subjectId, subjectId), eq(schema.notificationLedger.event, event)));
  }
}
