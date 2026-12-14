import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, gte, isNotNull, lte, notInArray } from 'drizzle-orm';
import * as schema from '../../../shared/infrastructure/persistence/schema';
import { TenantDatabase } from '../../../shared/infrastructure/persistence/tenant-database';
import {
  PAYMENT_REMINDER_KIND,
  type PaymentReminderCandidate,
  type PaymentReminderContext,
  type PaymentReminderReader,
} from '../application/payment-reminders';

@Injectable()
export class DrizzlePaymentReminderReader implements PaymentReminderReader {
  constructor(@Inject(TenantDatabase) private readonly db: TenantDatabase) {}

  // Runs in the system scope, where orders, stores and tenants are readable across tenants
  async findCandidates({ createdAfter, createdBefore, limit }: { createdAfter: Date; createdBefore: Date; limit: number }): Promise<PaymentReminderCandidate[]> {
    return this.db.tx
      .select({ tenantId: schema.orders.tenantId, orderId: schema.orders.id, createdAt: schema.orders.createdAt })
      .from(schema.orders)
      .innerJoin(schema.stores, eq(schema.stores.id, schema.orders.storeId))
      .innerJoin(schema.tenants, eq(schema.tenants.id, schema.orders.tenantId))
      .where(
        and(
          eq(schema.orders.status, 'pending_payment'),
          eq(schema.orders.isTest, false),
          eq(schema.stores.notifyBuyersWhatsappOnUnpaid, true),
          eq(schema.tenants.status, 'active'),
          gte(schema.orders.createdAt, createdAfter),
          lte(schema.orders.createdAt, createdBefore),
        ),
      )
      .orderBy(desc(schema.orders.createdAt))
      .limit(limit);
  }

  async find(orderId: string): Promise<PaymentReminderContext | null> {
    const [row] = await this.db.tx
      .select({
        storeId: schema.stores.id,
        storeName: schema.stores.name,
        notify: schema.stores.notifyBuyersWhatsappOnUnpaid,
        buyerName: schema.customers.name,
        buyerPhone: schema.customers.phone,
        erasedAt: schema.customers.erasedAt,
        totalCents: schema.orders.totalCents,
        isTest: schema.orders.isTest,
        status: schema.orders.status,
      })
      .from(schema.orders)
      .innerJoin(schema.customers, eq(schema.customers.id, schema.orders.customerId))
      .innerJoin(schema.stores, eq(schema.stores.id, schema.orders.storeId))
      .where(eq(schema.orders.id, orderId));
    if (!row) return null;

    // The latest link that is still worth following (not a canceled or refunded payment)
    const [payment] = await this.db.tx
      .select({ checkoutUrl: schema.payments.checkoutUrl, expiresAt: schema.payments.expiresAt })
      .from(schema.payments)
      .where(and(eq(schema.payments.orderId, orderId), isNotNull(schema.payments.checkoutUrl), notInArray(schema.payments.status, ['canceled', 'paid', 'refunded', 'partially_refunded'])))
      .orderBy(desc(schema.payments.createdAt))
      .limit(1);

    const entries = await this.db.tx
      .select({ event: schema.notificationLedger.event, outcome: schema.notificationLedger.outcome, createdAt: schema.notificationLedger.createdAt })
      .from(schema.notificationLedger)
      .where(and(eq(schema.notificationLedger.kind, PAYMENT_REMINDER_KIND), eq(schema.notificationLedger.subjectId, orderId)));
    const recorded: PaymentReminderContext['recorded'] = {};
    for (const entry of entries) {
      if (entry.event === 'reminder_1' || entry.event === 'reminder_2') recorded[entry.event] = { outcome: entry.outcome, at: entry.createdAt };
    }

    return {
      storeId: row.storeId,
      storeName: row.storeName,
      reference: orderId.slice(0, 8).toUpperCase(),
      buyerName: row.buyerName,
      buyerPhone: row.buyerPhone,
      buyerErased: row.erasedAt !== null,
      totalCents: row.totalCents,
      isTest: row.isTest,
      orderStatus: row.status,
      notify: row.notify,
      checkoutUrl: payment?.checkoutUrl ?? null,
      linkExpiresAt: payment?.expiresAt ?? null,
      recorded,
    };
  }
}
