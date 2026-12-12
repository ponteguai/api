import type { CredentialProvider, GatewayCredentialRecord } from '../domain/gateway-credentials';
import type { Payment, ProviderOrder } from '../domain/payment';
import type { Refund } from '../domain/refund';

export interface GatewayCredentialRepository {
  /** Creates or replaces the credentials of a store+provider. Throws ValidationError when the store does not exist. */
  upsert(record: GatewayCredentialRecord): Promise<void>;
  find(storeId: string, provider: CredentialProvider): Promise<GatewayCredentialRecord | null>;
  /** System scope: webhooks arrive knowing only the store id, so the tenant is discovered here. */
  findForWebhook(storeId: string, provider: CredentialProvider): Promise<GatewayCredentialRecord | null>;
}

export interface PaymentRepository {
  insert(payment: Payment): Promise<void>;
  update(payment: Payment): Promise<void>;
  findLatestForOrder(orderId: string): Promise<Payment | null>;
  listForOrder(orderId: string): Promise<Payment[]>;
}

export interface WebhookEventRepository {
  /** Returns false when the event was already processed. */
  recordIfNew(provider: string, eventId: string, eventType: string, tenantId: string, now: Date): Promise<boolean>;
}

export interface PaymentLinkRequest {
  /** Our order id; the provider echoes it back as the order `code`. */
  orderCode: string;
  items: { name: string; unitAmountCents: number; quantity: number }[];
  totalCents: number;
  acceptedMethods: ('credit_card' | 'pix' | 'boleto')[];
  maxInstallments: number;
  expiresInMinutes: number;
}

export interface RefundChargeRequest {
  amountCents: number;
  /** Provider cancellation reason code, when there is one for the refund reason. */
  reasonCode?: string | undefined;
}

/** The charge as the provider returned it after the cancellation; interpreted by `interpretRefundCall`. */
export interface RefundChargeResult {
  chargeStatus: string | null;
  canceledAmountCents: number | null;
  lastTransactionStatus: string | null;
}

export interface PaymentGateway {
  createPaymentLink(secretKey: string, request: PaymentLinkRequest): Promise<{ providerLinkId: string; url: string }>;
  /** The provider's own record of an order: the source of truth for whether it was paid. */
  getOrder(secretKey: string, providerOrderId: string): Promise<ProviderOrder>;
  /** Returns (part of) a paid charge to the buyer. Throws GatewayRejectedError when the provider refuses, GatewayError otherwise. */
  refundCharge(secretKey: string, chargeId: string, request: RefundChargeRequest): Promise<RefundChargeResult>;
}

export interface RefundRepository {
  insert(refund: Refund): Promise<void>;
  /** Writes the fields a refund changes after creation: status, charge/gateway references, failure, updatedAt. */
  save(refund: Refund): Promise<void>;
  findByKey(orderId: string, idempotencyKey: string): Promise<Refund | null>;
  findById(id: string): Promise<Refund | null>;
  /** Newest first. */
  listForOrder(orderId: string): Promise<Refund[]>;
  /** Atomically adds to `orders.refunded_cents` (the database refuses to go above the order total) and returns the new value. */
  addToOrderRefunded(orderId: string, amountCents: number, now: Date): Promise<number>;
}

export interface RefundNotice {
  tenantId: string;
  orderId: string;
  refund: Refund;
}

/** Tells the buyer a refund went through. Fire and forget: never throws, never blocks, logs its own failures. */
export interface RefundNotifier {
  refundSucceeded(notice: RefundNotice): void;
}

export const NO_REFUND_NOTIFICATIONS: RefundNotifier = { refundSucceeded: () => undefined };

export interface RefundNotificationContext {
  reference: string;
  buyerName: string | null;
  buyerEmail: string | null;
  storeName: string;
  storeContactEmail: string | null;
  /** The store's own frontend (its first allowed origin), when it has one: the e-mail links to it. */
  storeUrl: string | null;
  notifyBuyers: boolean;
  totalCents: number;
  refundedCents: number;
  /** The order was placed in test mode: the e-mail is marked as a test. */
  isTest: boolean;
  storeId: string;
  /** The buyer's phone as typed, for the WhatsApp message. */
  buyerPhone: string | null;
  /** The store sends WhatsApp messages on refunds. */
  notifyWhatsapp: boolean;
}

export interface RefundNotificationReader {
  find(orderId: string): Promise<RefundNotificationContext | null>;
}

export const GATEWAY_CREDENTIAL_REPOSITORY = Symbol('GatewayCredentialRepository');
export const PAYMENT_REPOSITORY = Symbol('PaymentRepository');
export const WEBHOOK_EVENT_REPOSITORY = Symbol('WebhookEventRepository');
export const PAYMENT_GATEWAY = Symbol('PaymentGateway');
export const REFUND_REPOSITORY = Symbol('RefundRepository');
export const REFUND_NOTIFIER = Symbol('RefundNotifier');
export const REFUND_NOTIFICATION_READER = Symbol('RefundNotificationReader');
