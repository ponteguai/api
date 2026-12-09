import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq } from 'drizzle-orm';
import { NotFoundError } from '../../../shared/domain/errors';
import { isForeignKeyViolation } from '../../../shared/infrastructure/persistence/pg-errors';
import * as schema from '../../../shared/infrastructure/persistence/schema';
import { TenantDatabase } from '../../../shared/infrastructure/persistence/tenant-database';
import type { GatewayCredentialRepository, PaymentRepository, WebhookEventRepository } from '../application/ports';
import type { CredentialMode, CredentialProvider, GatewayCredentialRecord, GatewayProvider } from '../domain/gateway-credentials';
import type { Payment, PaymentStatus } from '../domain/payment';

const toPayment = (row: typeof schema.payments.$inferSelect): Payment => ({
  ...row,
  provider: row.provider as GatewayProvider,
  status: row.status as PaymentStatus,
});

@Injectable()
export class DrizzleGatewayCredentialRepository implements GatewayCredentialRepository {
  constructor(@Inject(TenantDatabase) private readonly db: TenantDatabase) {}

  async upsert(record: GatewayCredentialRecord): Promise<void> {
    const replaceable = {
      secretCiphertext: record.secretCiphertext,
      mode: record.mode,
      publicKey: record.publicKey,
      webhookUsername: record.webhookUsername,
      webhookPasswordHash: record.webhookPasswordHash,
      updatedAt: record.updatedAt,
    };
    try {
      await this.db.tx
        .insert(schema.paymentCredentials)
        .values({ ...record })
        .onConflictDoUpdate({
          target: [schema.paymentCredentials.storeId, schema.paymentCredentials.provider],
          set: replaceable,
        });
    } catch (error) {
      if (isForeignKeyViolation(error)) throw new NotFoundError('Store', record.storeId);
      throw error;
    }
  }

  async find(storeId: string, provider: CredentialProvider): Promise<GatewayCredentialRecord | null> {
    const [row] = await this.db.tx
      .select()
      .from(schema.paymentCredentials)
      .where(and(eq(schema.paymentCredentials.storeId, storeId), eq(schema.paymentCredentials.provider, provider)));
    return row ? { ...row, provider: row.provider as CredentialProvider, mode: row.mode as CredentialMode } : null;
  }

  // Same query; it is only visible across tenants when the caller runs in the system scope
  findForWebhook(storeId: string, provider: CredentialProvider): Promise<GatewayCredentialRecord | null> {
    return this.find(storeId, provider);
  }
}

@Injectable()
export class DrizzlePaymentRepository implements PaymentRepository {
  constructor(@Inject(TenantDatabase) private readonly db: TenantDatabase) {}

  async insert(payment: Payment): Promise<void> {
    await this.db.tx.insert(schema.payments).values({ ...payment });
  }

  async update(payment: Payment): Promise<void> {
    await this.db.tx
      .update(schema.payments)
      .set({
        status: payment.status,
        providerOrderId: payment.providerOrderId,
        checkoutUrl: payment.checkoutUrl,
        updatedAt: payment.updatedAt,
      })
      .where(eq(schema.payments.id, payment.id));
  }

  async findLatestForOrder(orderId: string): Promise<Payment | null> {
    const [row] = await this.db.tx
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.orderId, orderId))
      .orderBy(desc(schema.payments.createdAt))
      .limit(1);
    return row ? toPayment(row) : null;
  }

  async listForOrder(orderId: string): Promise<Payment[]> {
    const rows = await this.db.tx
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.orderId, orderId))
      .orderBy(desc(schema.payments.createdAt));
    return rows.map(toPayment);
  }
}

@Injectable()
export class DrizzleWebhookEventRepository implements WebhookEventRepository {
  constructor(@Inject(TenantDatabase) private readonly db: TenantDatabase) {}

  async recordIfNew(provider: string, eventId: string, eventType: string, tenantId: string, now: Date): Promise<boolean> {
    const rows = await this.db.tx
      .insert(schema.webhookEvents)
      .values({ tenantId, provider, eventId, eventType, receivedAt: now })
      .onConflictDoNothing()
      .returning({ id: schema.webhookEvents.id });
    return rows.length > 0;
  }
}
