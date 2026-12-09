import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import * as schema from '../../../shared/infrastructure/persistence/schema';
import { TenantDatabase } from '../../../shared/infrastructure/persistence/tenant-database';
import type { ShipmentStatus } from '../domain/order';
import type { ShipmentEventRecord, ShipmentEventRepository, ShipmentLocator } from '../application/shipment-events';

const toRecord = (row: typeof schema.shipmentEvents.$inferSelect): ShipmentEventRecord => ({ ...row, status: row.status as ShipmentStatus | null });

@Injectable()
export class DrizzleShipmentEventRepository implements ShipmentEventRepository {
  constructor(@Inject(TenantDatabase) private readonly db: TenantDatabase) {}

  async insert(event: ShipmentEventRecord): Promise<boolean> {
    const rows = await this.db.tx
      .insert(schema.shipmentEvents)
      .values({ ...event })
      .onConflictDoNothing()
      .returning({ id: schema.shipmentEvents.id });
    return rows.length > 0;
  }

  async listForShipment(shipmentId: string): Promise<ShipmentEventRecord[]> {
    const rows = await this.db.tx
      .select()
      .from(schema.shipmentEvents)
      .where(eq(schema.shipmentEvents.shipmentId, shipmentId))
      .orderBy(desc(schema.shipmentEvents.occurredAt), desc(schema.shipmentEvents.createdAt), desc(schema.shipmentEvents.id));
    return rows.map(toRecord);
  }

  async listForOrder(orderId: string): Promise<ShipmentEventRecord[]> {
    const shipmentIds = this.db.tx.select({ id: schema.shipments.id }).from(schema.shipments).where(eq(schema.shipments.orderId, orderId));
    const rows = await this.db.tx
      .select()
      .from(schema.shipmentEvents)
      .where(inArray(schema.shipmentEvents.shipmentId, shipmentIds))
      .orderBy(desc(schema.shipmentEvents.occurredAt), desc(schema.shipmentEvents.createdAt), desc(schema.shipmentEvents.id));
    return rows.map(toRecord);
  }

  async findShipmentsByTracking(carrierCode: string, trackingCode: string): Promise<ShipmentLocator[]> {
    return this.locators(and(eq(schema.shipments.carrierCode, carrierCode), eq(schema.shipments.trackingCode, trackingCode)), 50);
  }

  async findDueForSync(carrierCode: string, staleBefore: Date, limit: number): Promise<ShipmentLocator[]> {
    return this.locators(
      and(
        eq(schema.shipments.carrierCode, carrierCode),
        inArray(schema.shipments.status, ['posted', 'in_transit']),
        or(isNull(schema.shipments.trackingSyncedAt), lt(schema.shipments.trackingSyncedAt, staleBefore)),
      ),
      limit,
    );
  }

  async claimForSync(shipmentId: string, staleBefore: Date, now: Date): Promise<boolean> {
    const rows = await this.db.tx
      .update(schema.shipments)
      .set({ trackingSyncedAt: now })
      .where(and(eq(schema.shipments.id, shipmentId), or(isNull(schema.shipments.trackingSyncedAt), lt(schema.shipments.trackingSyncedAt, staleBefore))))
      .returning({ id: schema.shipments.id });
    return rows.length > 0;
  }

  private async locators(where: ReturnType<typeof and>, limit: number): Promise<ShipmentLocator[]> {
    const rows = await this.db.tx
      .select({
        tenantId: schema.shipments.tenantId,
        orderId: schema.shipments.orderId,
        storeId: schema.orders.storeId,
        shipmentId: schema.shipments.id,
        trackingCode: schema.shipments.trackingCode,
      })
      .from(schema.shipments)
      .innerJoin(schema.orders, eq(schema.orders.id, schema.shipments.orderId))
      .where(where)
      .orderBy(sql`${schema.shipments.trackingSyncedAt} asc nulls first`)
      .limit(limit);
    return rows.map((row) => ({ ...row, trackingCode: row.trackingCode ?? '' }));
  }
}
