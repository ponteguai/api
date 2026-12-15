import { Inject, Injectable } from '@nestjs/common';
import { and, eq, inArray, sql, type AnyColumn, type SQL } from 'drizzle-orm';
import * as schema from '../../../shared/infrastructure/persistence/schema';
import { TenantDatabase } from '../../../shared/infrastructure/persistence/tenant-database';
import type { CustomerDataExport, CustomerErasureReport, CustomerPrivacyRepository } from '../application/privacy-ports';

/** Order statuses that still need the customer's contact data. */
const OPEN_ORDER_STATUSES = ['pending_payment', 'paid', 'in_fulfillment'];
const ERASED_SHIPMENT_NOTE = 'Removido (LGPD)';
const ERASED_PHONE = 'removido';

/**
 * WhatsApp numbers are stored as digits (`5545999990000`) and customers' phones as typed. Two numbers are the same person when
 * their last digits match (up to 10: DDD + number), the rule `findByContact` already uses. Null when there are too few digits.
 */
function phoneKey(phone: string | null): string | null {
  const digits = phone?.replace(/\D/g, '') ?? '';
  return digits.length >= 8 ? digits.slice(-10) : null;
}

const digitsOf = (column: SQL | AnyColumn) => sql`regexp_replace(${column}, '\\D', '', 'g')`;

/** Personal data of one customer across the tables that hold it. Runs in the caller's tenant transaction (row level security applies). */
@Injectable()
export class DrizzleCustomerPrivacyRepository implements CustomerPrivacyRepository {
  constructor(@Inject(TenantDatabase) private readonly db: TenantDatabase) {}

  async countOpenOrders(customerId: string): Promise<number> {
    const [row] = await this.db.tx
      .select({ total: sql<number>`count(*)::int` })
      .from(schema.orders)
      .where(and(eq(schema.orders.customerId, customerId), inArray(schema.orders.status, OPEN_ORDER_STATUSES)));
    return row?.total ?? 0;
  }

  private async phoneOf(customerId: string): Promise<string | null> {
    const [row] = await this.db.tx.select({ phone: schema.customers.phone }).from(schema.customers).where(eq(schema.customers.id, customerId));
    return row?.phone ?? null;
  }

  private conversationsOf(key: string | null): SQL {
    return key ? sql`right(${digitsOf(schema.conversations.contactPhone)}, ${key.length}::int) = ${key}` : sql`false`;
  }

  async collect(customerId: string, now: Date): Promise<CustomerDataExport | null> {
    const { tx } = this.db;
    const [customer] = await tx.select().from(schema.customers).where(eq(schema.customers.id, customerId));
    if (!customer) return null;

    const orders = await tx.select().from(schema.orders).where(eq(schema.orders.customerId, customerId)).orderBy(schema.orders.createdAt);
    const orderIds = orders.map((order) => order.id);
    const byOrder = <T extends { orderId: string }>(rows: T[], id: string) => rows.filter((row) => row.orderId === id);
    const items = orderIds.length ? await tx.select().from(schema.orderItems).where(inArray(schema.orderItems.orderId, orderIds)).orderBy(schema.orderItems.position) : [];
    const shipments = orderIds.length ? await tx.select().from(schema.shipments).where(inArray(schema.shipments.orderId, orderIds)).orderBy(schema.shipments.createdAt) : [];
    const shipmentIds = shipments.map((shipment) => shipment.id);
    const events = shipmentIds.length
      ? await tx
          .select()
          .from(schema.shipmentEvents)
          .where(and(inArray(schema.shipmentEvents.shipmentId, shipmentIds), eq(schema.shipmentEvents.visibleToBuyer, true)))
          .orderBy(schema.shipmentEvents.occurredAt)
      : [];
    const payments = orderIds.length ? await tx.select().from(schema.payments).where(inArray(schema.payments.orderId, orderIds)).orderBy(schema.payments.createdAt) : [];
    const refunds = orderIds.length ? await tx.select().from(schema.refunds).where(inArray(schema.refunds.orderId, orderIds)).orderBy(schema.refunds.createdAt) : [];
    const reviews = orderIds.length ? await tx.select().from(schema.orderReviews).where(inArray(schema.orderReviews.orderId, orderIds)) : [];

    const key = phoneKey(customer.phone);
    const requestRows = key
      ? await tx
          .select()
          .from(schema.orderRequests)
          .where(sql`right(${digitsOf(schema.orderRequests.contactPhone)}, ${key.length}::int) = ${key}`)
          .orderBy(schema.orderRequests.createdAt)
      : [];
    const conversationRows = await tx.select().from(schema.conversations).where(this.conversationsOf(key)).orderBy(schema.conversations.createdAt);
    const conversationIds = conversationRows.map((conversation) => conversation.id);
    const messageRows = conversationIds.length
      ? await tx.select().from(schema.messages).where(inArray(schema.messages.conversationId, conversationIds)).orderBy(schema.messages.createdAt)
      : [];

    return {
      generatedAt: now,
      customer: { id: customer.id, name: customer.name, phone: customer.phone, email: customer.email, kind: customer.kind, createdAt: customer.createdAt },
      orders: orders.map((order) => ({
        id: order.id,
        storeId: order.storeId,
        status: order.status,
        isTest: order.isTest,
        totalCents: order.totalCents,
        refundedCents: order.refundedCents,
        notes: order.notes,
        shippingAddress: order.shippingAddress,
        createdAt: order.createdAt,
        paidAt: order.paidAt,
        items: byOrder(items, order.id).map((item) => ({ description: item.description, quantity: item.quantity, unitPriceCents: item.unitPriceCents })),
        shipments: byOrder(shipments, order.id).map((shipment) => ({
          carrier: shipment.carrier,
          trackingCode: shipment.trackingCode,
          status: shipment.status,
          estimatedDeliveryDate: shipment.estimatedDeliveryDate,
          contactName: shipment.contactName,
          contactPhone: shipment.contactPhone,
          notes: shipment.notes,
          events: events
            .filter((event) => event.shipmentId === shipment.id)
            .map((event) => ({ occurredAt: event.occurredAt, status: event.status, description: event.description, location: event.location })),
        })),
        payments: byOrder(payments, order.id).map((payment) => ({ provider: payment.provider, status: payment.status, amountCents: payment.amountCents, createdAt: payment.createdAt })),
        refunds: byOrder(refunds, order.id).map((refund) => ({ status: refund.status, amountCents: refund.amountCents, reason: refund.reason, createdAt: refund.createdAt })),
        review: byOrder(reviews, order.id).map((review) => ({ rating: review.rating, comment: review.comment, createdAt: review.createdAt }))[0] ?? null,
      })),
      orderRequests: requestRows.map((request) => ({ createdAt: request.createdAt, status: request.status, contactName: request.contactName, items: request.items, notes: request.notes })),
      conversations: conversationRows.map((conversation) => ({
        startedAt: conversation.createdAt,
        contactName: conversation.contactName,
        messages: messageRows
          .filter((message) => message.conversationId === conversation.id)
          .map((message) => ({ at: message.createdAt, direction: message.direction as 'in' | 'out', sender: message.sender, text: message.body })),
      })),
    };
  }

  async erase(customerId: string): Promise<CustomerErasureReport> {
    const { tx } = this.db;
    const key = phoneKey(await this.phoneOf(customerId));

    const orderIds = (await tx.select({ id: schema.orders.id }).from(schema.orders).where(eq(schema.orders.customerId, customerId))).map((row) => row.id);
    let shipmentCount = 0;
    if (orderIds.length > 0) {
      const shipmentIds = (await tx.select({ id: schema.shipments.id }).from(schema.shipments).where(inArray(schema.shipments.orderId, orderIds))).map((row) => row.id);
      shipmentCount = shipmentIds.length;
      if (shipmentIds.length > 0) {
        await tx.update(schema.shipments).set({ contactName: null, contactPhone: null, notes: null }).where(inArray(schema.shipments.id, shipmentIds));
        // Manual timeline entries are free text typed by staff; carrier events are not about the person
        await tx.update(schema.shipmentEvents).set({ raw: null }).where(inArray(schema.shipmentEvents.shipmentId, shipmentIds));
        await tx
          .update(schema.shipmentEvents)
          .set({ description: ERASED_SHIPMENT_NOTE, location: null })
          .where(and(inArray(schema.shipmentEvents.shipmentId, shipmentIds), eq(schema.shipmentEvents.source, 'manual')));
      }
      // No delivery address, no notes and no way back into the order page: the tracking token and its sealed copy go
      await tx.update(schema.orders).set({ shippingAddress: null, notes: null, publicTokenHash: null }).where(inArray(schema.orders.id, orderIds));
      // The rating stays (it says nothing about the person); what they wrote may, so it goes
      await tx.update(schema.orderReviews).set({ comment: null }).where(inArray(schema.orderReviews.orderId, orderIds));
      await tx.delete(schema.checkoutRequests).where(inArray(schema.checkoutRequests.orderId, orderIds));
    }

    let orderRequests = 0;
    let conversations = 0;
    let messages = 0;
    if (key) {
      const requested = await tx
        .update(schema.orderRequests)
        .set({ contactPhone: ERASED_PHONE, contactName: null, notes: null })
        .where(sql`right(${digitsOf(schema.orderRequests.contactPhone)}, ${key.length}::int) = ${key}`)
        .returning({ id: schema.orderRequests.id });
      orderRequests = requested.length;

      const found = await tx.select({ id: schema.conversations.id }).from(schema.conversations).where(this.conversationsOf(key));
      const ids = found.map((row) => row.id);
      if (ids.length > 0) {
        const [count] = await tx.select({ total: sql<number>`count(*)::int` }).from(schema.messages).where(inArray(schema.messages.conversationId, ids));
        messages = count?.total ?? 0;
        // Messages and queued AI jobs go with their conversation (cascade); requests keep their row with the link cleared
        await tx.delete(schema.conversations).where(inArray(schema.conversations.id, ids));
        conversations = ids.length;
      }
    }

    return { orders: orderIds.length, shipments: shipmentCount, orderRequests, conversations, messages };
  }
}
