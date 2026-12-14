import { Inject, Injectable } from '@nestjs/common';
import { and, asc, count, desc, eq, gte, ilike, inArray, lt, or, sql } from 'drizzle-orm';
import { ValidationError } from '../../../shared/domain/errors';
import { isForeignKeyViolation } from '../../../shared/infrastructure/persistence/pg-errors';
import * as schema from '../../../shared/infrastructure/persistence/schema';
import { TenantDatabase } from '../../../shared/infrastructure/persistence/tenant-database';
import type { OrderListFilter, OrderOrigin, OrderRepository, OrderSummary, OrderingCatalog, ProductPricing } from '../application/ports';
import { Order, type OrderStatus, type Shipment, type ShipmentStatus } from '../domain/order';

@Injectable()
export class DrizzleOrderRepository implements OrderRepository {
  constructor(@Inject(TenantDatabase) private readonly db: TenantDatabase) {}

  async insert(order: Order, origin?: OrderOrigin): Promise<void> {
    const snapshot = order.toSnapshot();
    const { tx } = this.db;
    try {
      await tx.insert(schema.orders).values({
        id: snapshot.id,
        tenantId: snapshot.tenantId,
        storeId: snapshot.storeId,
        customerId: snapshot.customerId,
        status: snapshot.status,
        totalCents: snapshot.totalCents,
        notes: snapshot.notes,
        shippingAddress: snapshot.shippingAddress,
        paidAt: snapshot.paidAt,
        isTest: snapshot.isTest,
        source: origin?.source ?? null,
        conversationId: origin?.conversationId ?? null,
        createdAt: snapshot.createdAt,
        updatedAt: snapshot.updatedAt,
      });
      await tx.insert(schema.orderItems).values(
        snapshot.items.map((item, position) => ({
          id: item.id,
          tenantId: snapshot.tenantId,
          orderId: snapshot.id,
          productId: item.productId,
          description: item.description,
          quantity: item.quantity,
          unitPriceCents: item.unitPriceCents,
          position,
        })),
      );
    } catch (error) {
      if (isForeignKeyViolation(error)) throw new ValidationError('storeId or a referenced product does not exist');
      throw error;
    }
  }

  async findById(id: string, options: { forUpdate?: boolean } = {}): Promise<Order | null> {
    const { tx } = this.db;
    const orderQuery = tx.select().from(schema.orders).where(eq(schema.orders.id, id));
    const [row] = options.forUpdate ? await orderQuery.for('update') : await orderQuery;
    if (!row) return null;

    const items = await tx
      .select()
      .from(schema.orderItems)
      .where(eq(schema.orderItems.orderId, id))
      .orderBy(asc(schema.orderItems.position), asc(schema.orderItems.id));
    const shipmentRows = await tx
      .select()
      .from(schema.shipments)
      .where(eq(schema.shipments.orderId, id))
      .orderBy(asc(schema.shipments.createdAt), asc(schema.shipments.id));
    const shipmentItemRows = shipmentRows.length
      ? await tx
          .select()
          .from(schema.shipmentItems)
          .where(inArray(schema.shipmentItems.shipmentId, shipmentRows.map((shipment) => shipment.id)))
      : [];

    const positionOf = (orderItemId: string) => items.findIndex((item) => item.id === orderItemId);
    const shipments: Shipment[] = shipmentRows.map((shipment) => ({
      id: shipment.id,
      carrier: shipment.carrier,
      carrierCode: shipment.carrierCode,
      trackingCode: shipment.trackingCode,
      trackingUrl: null,
      status: shipment.status as ShipmentStatus,
      estimatedDeliveryDate: shipment.estimatedDeliveryDate,
      contactName: shipment.contactName,
      contactPhone: shipment.contactPhone,
      notes: shipment.notes,
      items: shipmentItemRows
        .filter((item) => item.shipmentId === shipment.id)
        .sort((a, b) => positionOf(a.orderItemId) - positionOf(b.orderItemId))
        .map((item) => ({ orderItemId: item.orderItemId, quantity: item.quantity })),
      createdAt: shipment.createdAt,
      updatedAt: shipment.updatedAt,
    }));

    return Order.rehydrate({
      id: row.id,
      tenantId: row.tenantId,
      storeId: row.storeId,
      customerId: row.customerId,
      status: row.status as OrderStatus,
      totalCents: row.totalCents,
      notes: row.notes,
      shippingAddress: row.shippingAddress ?? null,
      paidAt: row.paidAt,
      refundedCents: row.refundedCents,
      isTest: row.isTest,
      items: items.map((item) => ({
        id: item.id,
        productId: item.productId,
        description: item.description,
        quantity: item.quantity,
        unitPriceCents: item.unitPriceCents,
      })),
      shipments,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    });
  }

  async save(order: Order): Promise<void> {
    const snapshot = order.toSnapshot();
    const { tx } = this.db;

    await tx
      .update(schema.orders)
      .set({ status: snapshot.status, paidAt: snapshot.paidAt, notes: snapshot.notes, shippingAddress: snapshot.shippingAddress, updatedAt: snapshot.updatedAt })
      .where(eq(schema.orders.id, snapshot.id));

    for (const shipment of snapshot.shipments) {
      const columns = {
        carrier: shipment.carrier,
        carrierCode: shipment.carrierCode,
        trackingCode: shipment.trackingCode,
        status: shipment.status,
        estimatedDeliveryDate: shipment.estimatedDeliveryDate,
        contactName: shipment.contactName,
        contactPhone: shipment.contactPhone,
        notes: shipment.notes,
        updatedAt: shipment.updatedAt,
      };
      await tx
        .insert(schema.shipments)
        .values({ id: shipment.id, tenantId: snapshot.tenantId, orderId: snapshot.id, createdAt: shipment.createdAt, ...columns })
        .onConflictDoUpdate({ target: schema.shipments.id, set: columns });

      // Shipment items never change after creation
      if (shipment.items.length > 0) {
        await tx
          .insert(schema.shipmentItems)
          .values(
            shipment.items.map((item) => ({
              tenantId: snapshot.tenantId,
              shipmentId: shipment.id,
              orderItemId: item.orderItemId,
              quantity: item.quantity,
            })),
          )
          .onConflictDoNothing();
      }
    }
  }

  async listByCustomer(customerId: string, limit: number): Promise<Order[]> {
    const rows = await this.db.tx
      .select({ id: schema.orders.id })
      .from(schema.orders)
      .where(eq(schema.orders.customerId, customerId))
      .orderBy(desc(schema.orders.createdAt), desc(schema.orders.id))
      .limit(limit);
    const orders = await Promise.all(rows.map((row) => this.findById(row.id)));
    return orders.flatMap((order) => (order ? [order] : []));
  }

  async findParties(customerId: string, storeId: string) {
    const { tx } = this.db;
    const [customer] = await tx
      .select({ id: schema.customers.id, name: schema.customers.name, phone: schema.customers.phone, email: schema.customers.email, kind: schema.customers.kind })
      .from(schema.customers)
      .where(eq(schema.customers.id, customerId));
    const [store] = await tx
      .select({ id: schema.stores.id, name: schema.stores.name, slug: schema.stores.slug })
      .from(schema.stores)
      .where(eq(schema.stores.id, storeId));
    return { customer: customer ? { ...customer, kind: customer.kind as 'retail' | 'wholesale' } : null, store: store ?? null };
  }

  async list({ status, storeId, customerId, search, paymentStatus, test, from, to, limit, offset }: OrderListFilter): Promise<OrderSummary[]> {
    const rows = await this.db.tx
      .select({
        id: schema.orders.id,
        storeId: schema.orders.storeId,
        storeName: schema.stores.name,
        customerId: schema.orders.customerId,
        customerName: schema.customers.name,
        status: schema.orders.status,
        totalCents: schema.orders.totalCents,
        refundedCents: schema.orders.refundedCents,
        paidAt: schema.orders.paidAt,
        isTest: schema.orders.isTest,
        createdAt: schema.orders.createdAt,
      })
      .from(schema.orders)
      .innerJoin(schema.stores, eq(schema.stores.id, schema.orders.storeId))
      .innerJoin(schema.customers, eq(schema.customers.id, schema.orders.customerId))
      .where(this.matching({ status, storeId, customerId, search, paymentStatus, test, from, to }))
      .orderBy(desc(schema.orders.createdAt), desc(schema.orders.id))
      .limit(limit)
      .offset(offset);
    return rows.map((row) => ({ ...row, status: row.status as OrderStatus }));
  }

  async count(filter: Omit<OrderListFilter, 'limit' | 'offset'>): Promise<number> {
    const [row] = await this.db.tx
      .select({ total: count() })
      .from(schema.orders)
      .innerJoin(schema.customers, eq(schema.customers.id, schema.orders.customerId))
      .where(this.matching(filter));
    return row?.total ?? 0;
  }

  private matching({ status, storeId, customerId, search, paymentStatus, test, from, to }: Omit<OrderListFilter, 'limit' | 'offset'>) {
    const escaped = search?.replace(/[\\%_]/g, '\\$&');
    return and(
      status ? eq(schema.orders.status, status) : undefined,
      storeId ? eq(schema.orders.storeId, storeId) : undefined,
      customerId ? eq(schema.orders.customerId, customerId) : undefined,
      test === 'exclude' ? eq(schema.orders.isTest, false) : test === 'only' ? eq(schema.orders.isTest, true) : undefined,
      paymentStatus ? sql`exists (select 1 from ${schema.payments} where ${schema.payments.orderId} = ${schema.orders.id} and ${schema.payments.status} = ${paymentStatus})` : undefined,
      from ? gte(schema.orders.createdAt, from) : undefined,
      to ? lt(schema.orders.createdAt, to) : undefined,
      escaped ? or(ilike(schema.customers.name, `%${escaped}%`), sql`${schema.orders.id}::text ilike ${`${escaped.toLowerCase()}%`}`) : undefined,
    );
  }
}

@Injectable()
export class DrizzleOrderingCatalog implements OrderingCatalog {
  constructor(@Inject(TenantDatabase) private readonly db: TenantDatabase) {}

  async findProducts(ids: string[]): Promise<ProductPricing[]> {
    if (ids.length === 0) return [];
    return this.db.tx
      .select({
        id: schema.products.id,
        name: schema.products.name,
        retailPriceCents: schema.products.retailPriceCents,
        wholesalePriceCents: schema.products.wholesalePriceCents,
        active: schema.products.active,
      })
      .from(schema.products)
      .where(inArray(schema.products.id, ids));
  }

  async findCustomerKind(customerId: string): Promise<'retail' | 'wholesale' | null> {
    const [row] = await this.db.tx
      .select({ kind: schema.customers.kind })
      .from(schema.customers)
      .where(eq(schema.customers.id, customerId));
    return row ? (row.kind as 'retail' | 'wholesale') : null;
  }
}
