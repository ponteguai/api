import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, sql } from 'drizzle-orm';
import { BusinessRuleError } from '../../../shared/domain/errors';
import { externalFrontendUrl } from '../../../shared/domain/external-frontend';
import * as schema from '../../../shared/infrastructure/persistence/schema';
import { TenantDatabase } from '../../../shared/infrastructure/persistence/tenant-database';
import type { RefundNotificationContext, RefundNotificationReader, RefundRepository } from '../application/ports';
import type { Refund, RefundReason, RefundSource, RefundStatus } from '../domain/refund';

const toRefund = (row: typeof schema.refunds.$inferSelect): Refund => ({
  ...row,
  reason: row.reason as RefundReason,
  status: row.status as RefundStatus,
  source: row.source as RefundSource,
});

@Injectable()
export class DrizzleRefundRepository implements RefundRepository {
  constructor(@Inject(TenantDatabase) private readonly db: TenantDatabase) {}

  async insert(refund: Refund): Promise<void> {
    await this.db.tx.insert(schema.refunds).values({ ...refund });
  }

  async save(refund: Refund): Promise<void> {
    await this.db.tx
      .update(schema.refunds)
      .set({
        status: refund.status,
        chargeRef: refund.chargeRef,
        gatewayRef: refund.gatewayRef,
        failureCode: refund.failureCode,
        failureMessage: refund.failureMessage,
        updatedAt: refund.updatedAt,
      })
      .where(eq(schema.refunds.id, refund.id));
  }

  async findByKey(orderId: string, idempotencyKey: string): Promise<Refund | null> {
    const [row] = await this.db.tx
      .select()
      .from(schema.refunds)
      .where(and(eq(schema.refunds.orderId, orderId), eq(schema.refunds.idempotencyKey, idempotencyKey)));
    return row ? toRefund(row) : null;
  }

  async findById(id: string): Promise<Refund | null> {
    const [row] = await this.db.tx.select().from(schema.refunds).where(eq(schema.refunds.id, id));
    return row ? toRefund(row) : null;
  }

  async listForOrder(orderId: string): Promise<Refund[]> {
    const rows = await this.db.tx.select().from(schema.refunds).where(eq(schema.refunds.orderId, orderId)).orderBy(desc(schema.refunds.createdAt), desc(schema.refunds.id));
    return rows.map(toRefund);
  }

  async addToOrderRefunded(orderId: string, amountCents: number, now: Date): Promise<number> {
    // The CHECK (refunded_cents <= total_cents) is the last line of defence behind the row lock
    const [row] = await this.db.tx
      .update(schema.orders)
      .set({ refundedCents: sql`${schema.orders.refundedCents} + ${amountCents}`, updatedAt: now })
      .where(and(eq(schema.orders.id, orderId), sql`${schema.orders.refundedCents} + ${amountCents} <= ${schema.orders.totalCents}`))
      .returning({ refundedCents: schema.orders.refundedCents });
    if (!row) throw new BusinessRuleError('the refund would exceed the order total');
    return row.refundedCents;
  }
}

@Injectable()
export class DrizzleRefundNotificationReader implements RefundNotificationReader {
  constructor(@Inject(TenantDatabase) private readonly db: TenantDatabase) {}

  async find(orderId: string): Promise<RefundNotificationContext | null> {
    const [row] = await this.db.tx
      .select({
        orderId: schema.orders.id,
        totalCents: schema.orders.totalCents,
        refundedCents: schema.orders.refundedCents,
        isTest: schema.orders.isTest,
        buyerName: schema.customers.name,
        buyerEmail: schema.customers.email,
        storeName: schema.stores.name,
        storeContactEmail: schema.stores.contactEmail,
        allowedOrigins: schema.stores.allowedOrigins,
        storeId: schema.stores.id,
        buyerPhone: schema.customers.phone,
        notifyWhatsapp: schema.stores.notifyBuyersWhatsappOnRefund,
        notifyBuyers: schema.stores.notifyBuyersOnRefund,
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
      totalCents: row.totalCents,
      refundedCents: row.refundedCents,
      isTest: row.isTest,
    };
  }
}
