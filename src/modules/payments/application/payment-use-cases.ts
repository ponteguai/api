import { randomUUID, timingSafeEqual } from 'node:crypto';
import type { SecretVault } from '../../../shared/application/secret-vault.port';
import type { TenantTransactionRunner } from '../../../shared/application/tenant-transaction-runner.port';
import {
  BusinessRuleError,
  NotFoundError,
  UnauthenticatedError,
  ValidationError,
} from '../../../shared/domain/errors';
import { assertUuid, isUuid } from '../../../shared/domain/validation';
import type { OrderRepository } from '../../orders/application/ports';
import { verifyWebhookPassword } from '../domain/gateway-credentials';
import {
  confirmClaim,
  interpretPagarmeEvent,
  newPendingPayment,
  nextPaymentStatus,
  type Payment,
  type PaymentWebhookEvent,
} from '../domain/payment';
import {
  NO_REFUND_NOTIFICATIONS,
  type GatewayCredentialRepository,
  type PaymentGateway,
  type PaymentRepository,
  type RefundNotifier,
  type WebhookEventRepository,
} from './ports';
import type { RefundReconciler } from './refund-use-cases';
import type { Refund } from '../domain/refund';
import { NO_AUDIT, type AuditLogger } from '../../audit/application/audit';
import { AUDIT_ACTIONS } from '../../audit/domain/audit';
import { secretPurpose } from './use-cases';

interface Clock {
  newId: () => string;
  now: () => Date;
}

const defaultClock: Clock = { newId: randomUUID, now: () => new Date() };

const METHODS = ['credit_card', 'pix', 'boleto'] as const;
type Method = (typeof METHODS)[number];
const LINK_TTL_MINUTES = 7 * 24 * 60;

const safeEqual = (a: string, b: string) => {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
};

export interface CreatePaymentLinkInput {
  acceptedMethods?: unknown;
  maxInstallments?: unknown;
}

export class CreatePaymentLink {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly orders: OrderRepository,
    private readonly credentials: GatewayCredentialRepository,
    private readonly payments: PaymentRepository,
    private readonly gateway: PaymentGateway,
    private readonly vault: SecretVault,
    private readonly clock: Clock = defaultClock,
    private readonly audit: AuditLogger = NO_AUDIT,
  ) {}

  async execute(tenantId: string, orderId: string, input: CreatePaymentLinkInput = {}): Promise<Payment> {
    assertUuid(orderId, 'orderId');
    const acceptedMethods = this.parseMethods(input.acceptedMethods);
    const maxInstallments = input.maxInstallments === undefined ? 1 : Number(input.maxInstallments);
    if (!Number.isInteger(maxInstallments) || maxInstallments < 1 || maxInstallments > 12) {
      throw new ValidationError('maxInstallments must be an integer between 1 and 12');
    }

    // The order row stays locked while the link is created, so concurrent calls cannot issue two links.
    return this.runner.run(tenantId, async () => {
      const order = await this.orders.findById(orderId, { forUpdate: true });
      if (!order) throw new NotFoundError('Order', orderId);
      const snapshot = order.toSnapshot();
      if (snapshot.status !== 'pending_payment') {
        throw new BusinessRuleError(`order is ${snapshot.status}; only pending_payment orders can be charged`);
      }
      if (snapshot.items.some((item) => item.unitPriceCents <= 0)) {
        throw new BusinessRuleError('items with a zero price cannot be charged through a payment link');
      }

      const now = this.clock.now();
      const existing = await this.payments.findLatestForOrder(orderId);
      if (existing && existing.status === 'pending' && existing.checkoutUrl && (!existing.expiresAt || existing.expiresAt > now)) {
        return existing;
      }

      const credential = await this.credentials.find(snapshot.storeId, 'pagarme');
      if (!credential) throw new BusinessRuleError('configure the Pagar.me credentials of this store first');
      const secretKey = await this.vault.decrypt(credential.secretCiphertext, {
        tenantId,
        purpose: secretPurpose('pagarme', snapshot.storeId),
      });

      const link = await this.gateway.createPaymentLink(secretKey, {
        orderCode: snapshot.id,
        items: snapshot.items.map((item) => ({
          name: item.description,
          unitAmountCents: item.unitPriceCents,
          quantity: item.quantity,
        })),
        totalCents: snapshot.totalCents,
        acceptedMethods,
        maxInstallments,
        expiresInMinutes: LINK_TTL_MINUTES,
      });

      const payment = newPendingPayment(
        {
          id: this.clock.newId(),
          tenantId,
          orderId: snapshot.id,
          storeId: snapshot.storeId,
          provider: 'pagarme',
          providerLinkId: link.providerLinkId,
          checkoutUrl: link.url,
          amountCents: snapshot.totalCents,
          expiresAt: new Date(now.getTime() + LINK_TTL_MINUTES * 60_000),
        },
        now,
      );
      await this.payments.insert(payment);
      await this.audit.record({
        tenantId,
        storeId: snapshot.storeId,
        action: AUDIT_ACTIONS.orderPaymentLinkCreated,
        entityType: 'payment',
        entityId: payment.id,
        summary: `Payment link created for order ${orderId.slice(0, 8).toUpperCase()}`,
        changes: { provider: payment.provider, amountCents: payment.amountCents, status: payment.status },
      });
      return payment;
    });
  }

  private parseMethods(value: unknown): Method[] {
    if (value === undefined) return ['pix', 'credit_card', 'boleto'];
    if (!Array.isArray(value) || value.length === 0 || !value.every((method) => (METHODS as readonly unknown[]).includes(method))) {
      throw new ValidationError(`acceptedMethods must be a non-empty list of: ${METHODS.join(', ')}`);
    }
    return [...new Set(value as Method[])];
  }
}

export class ListOrderPayments {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly payments: PaymentRepository,
  ) {}

  async execute(tenantId: string, orderId: string): Promise<Payment[]> {
    assertUuid(orderId, 'orderId');
    return this.runner.run(tenantId, () => this.payments.listForOrder(orderId));
  }
}

export interface WebhookOutcome {
  handled: boolean;
  reason?: string;
}

/**
 * Pagar.me webhooks only authenticate with Basic auth, so the payload is never trusted:
 * the order is fetched from the provider (with the tenant's own key) and the claim must match its state.
 */
export class HandlePagarmeWebhook {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly orders: OrderRepository,
    private readonly credentials: GatewayCredentialRepository,
    private readonly payments: PaymentRepository,
    private readonly events: WebhookEventRepository,
    private readonly gateway: PaymentGateway,
    private readonly vault: SecretVault,
    private readonly clock: Clock = defaultClock,
    private readonly reconciler: RefundReconciler | null = null,
    private readonly notifier: RefundNotifier = NO_REFUND_NOTIFICATIONS,
    private readonly audit: AuditLogger = NO_AUDIT,
  ) {}

  async execute(input: { storeId: string; username: string; password: string; event: PaymentWebhookEvent }): Promise<WebhookOutcome> {
    const unauthorized = () => new UnauthenticatedError('Invalid webhook credentials');
    if (!isUuid(input.storeId)) throw unauthorized();

    const credential = await this.runner.runAsSystem(() => this.credentials.findForWebhook(input.storeId, 'pagarme'));
    const authenticated =
      credential !== null &&
      safeEqual(credential.webhookUsername, input.username) &&
      verifyWebhookPassword(credential.webhookPasswordHash, input.password);
    if (!credential || !authenticated) throw unauthorized();

    const interpreted = interpretPagarmeEvent(input.event.type, input.event.data);
    if (!interpreted) return { handled: false, reason: 'ignored_event' };

    const secretKey = await this.vault.decrypt(credential.secretCiphertext, {
      tenantId: credential.tenantId,
      purpose: secretPurpose('pagarme', credential.storeId),
    });
    const providerOrder = await this.gateway.getOrder(secretKey, interpreted.providerOrderId);
    const status = confirmClaim(interpreted.claim, providerOrder);
    if (!status) return { handled: false, reason: 'not_confirmed_by_provider' };
    if (!providerOrder.code || !isUuid(providerOrder.code)) return { handled: false, reason: 'unknown_order_code' };
    const orderId = providerOrder.code;

    const notices: Refund[] = [];
    const outcome = await this.runner.run(credential.tenantId, async (): Promise<WebhookOutcome> => {
      const now = this.clock.now();
      if (input.event.id && !(await this.events.recordIfNew('pagarme', input.event.id, input.event.type, credential.tenantId, now))) {
        return { handled: false, reason: 'duplicate' };
      }

      const order = await this.orders.findById(orderId, { forUpdate: true });
      if (!order) return { handled: false, reason: 'unknown_order' };
      const snapshot = order.toSnapshot();
      // The webhook URL is per store: an order of another store can never be touched through it
      if (snapshot.storeId !== credential.storeId) return { handled: false, reason: 'order_of_another_store' };

      if (interpreted.claim === 'refund_sync') {
        if (!this.reconciler) return { handled: false, reason: 'refunds_not_supported' };
        const settled = await this.reconciler.reconcile(snapshot, providerOrder);
        notices.push(...settled);
        for (const refund of settled) {
          await this.audit.record({
            tenantId: credential.tenantId,
            storeId: credential.storeId,
            action: AUDIT_ACTIONS.orderRefundSucceeded,
            entityType: 'refund',
            entityId: refund.id,
            summary: `Refund of ${refund.amountCents} centavos confirmed by the payment gateway (${refund.source})`,
            changes: { orderId, amountCents: refund.amountCents, reason: refund.reason, status: refund.status, source: refund.source },
            actor: { type: 'webhook', id: 'pagarme', label: null },
          });
        }
        return { handled: true };
      }
      if (status === 'paid' && (providerOrder.amountCents ?? 0) < snapshot.totalCents) {
        return { handled: false, reason: 'amount_below_order_total' };
      }

      const payment = await this.payments.findLatestForOrder(orderId);
      if (payment) {
        await this.payments.update({
          ...payment,
          status: nextPaymentStatus(payment.status, status),
          providerOrderId: providerOrder.id,
          updatedAt: now,
        });
      } else {
        await this.payments.insert({
          ...newPendingPayment(
            {
              id: this.clock.newId(),
              tenantId: credential.tenantId,
              orderId,
              storeId: credential.storeId,
              provider: 'pagarme',
              providerLinkId: null,
              checkoutUrl: null,
              amountCents: snapshot.totalCents,
              expiresAt: null,
            },
            now,
          ),
          status,
          providerOrderId: providerOrder.id,
        });
      }

      // A paid order that was cancelled meanwhile stays cancelled; the payment record shows it needs a refund.
      if (status === 'paid' && snapshot.status === 'pending_payment') {
        order.markPaid(now);
        await this.orders.save(order);
        await this.audit.record({
          tenantId: credential.tenantId,
          storeId: credential.storeId,
          action: AUDIT_ACTIONS.orderMarkedPaid,
          entityType: 'order',
          entityId: orderId,
          summary: `Order ${orderId.slice(0, 8).toUpperCase()} paid (confirmed by the payment gateway)`,
          changes: { status: order.toSnapshot().status, totalCents: snapshot.totalCents },
          actor: { type: 'webhook', id: 'pagarme', label: null },
        });
      }
      return { handled: true };
    });
    for (const refund of notices) this.notifier.refundSucceeded({ tenantId: credential.tenantId, orderId, refund });
    return outcome;
  }
}
