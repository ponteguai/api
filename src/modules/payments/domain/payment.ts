import { assertCents } from '../../../shared/domain/validation';
import type { GatewayProvider } from './gateway-credentials';

export type PaymentStatus = 'pending' | 'paid' | 'failed' | 'canceled' | 'refunded' | 'partially_refunded';

export interface Payment {
  id: string;
  tenantId: string;
  orderId: string;
  storeId: string;
  provider: GatewayProvider;
  providerLinkId: string | null;
  providerOrderId: string | null;
  checkoutUrl: string | null;
  status: PaymentStatus;
  amountCents: number;
  expiresAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export function newPendingPayment(
  input: {
    id: string;
    tenantId: string;
    orderId: string;
    storeId: string;
    provider: GatewayProvider;
    providerLinkId: string | null;
    checkoutUrl: string | null;
    amountCents: number;
    expiresAt: Date | null;
  },
  now: Date,
): Payment {
  assertCents(input.amountCents, 'amountCents');
  return { ...input, providerOrderId: null, status: 'pending', createdAt: now, updatedAt: now };
}

/**
 * A paid payment never regresses (late failure notifications are noise), except into the refund states, which only advance:
 * paid -> partially_refunded -> refunded. Failed or canceled attempts may still turn into paid when the customer retries.
 */
export function nextPaymentStatus(current: PaymentStatus, incoming: PaymentStatus): PaymentStatus {
  if (current === 'refunded') return 'refunded';
  if (current === 'partially_refunded') return incoming === 'refunded' ? 'refunded' : 'partially_refunded';
  if (current === 'paid') return incoming === 'refunded' || incoming === 'partially_refunded' ? incoming : 'paid';
  return incoming;
}

/** One charge of a provider order (Pagar.me: an order has one or more charges, each with one payment method). */
export interface ProviderCharge {
  id: string;
  status: string;
  /** `credit_card`, `pix`, `boleto`, ... as the provider names it. */
  paymentMethod: string | null;
  amountCents: number;
  paidAmountCents: number;
  /** What the provider already returned to the buyer on this charge. */
  canceledAmountCents: number;
}

export interface ProviderOrder {
  id: string;
  /** Our order id, echoed back by the provider (`order_code` of the payment link). */
  code: string | null;
  status: string;
  amountCents: number | null;
  charges: ProviderCharge[];
}

export interface PaymentWebhookEvent {
  id?: string;
  type: string;
  data: unknown;
}

export interface InterpretedEvent {
  providerOrderId: string;
  /** What the event claims; it is only accepted when the provider's own API confirms it. `refund_sync` = the charge's refunded amount changed. */
  claim: Exclude<PaymentStatus, 'pending' | 'refunded' | 'partially_refunded'> | 'refund_sync';
}

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
const asString = (value: unknown): string | null => (typeof value === 'string' && value.length > 0 ? value : null);

const ORDER_EVENTS: Record<string, InterpretedEvent['claim']> = {
  'order.paid': 'paid',
  'order.payment_failed': 'failed',
  'order.canceled': 'canceled',
};
const CHARGE_EVENTS: Record<string, InterpretedEvent['claim']> = {
  'charge.paid': 'paid',
  'charge.payment_failed': 'failed',
  'charge.refunded': 'refund_sync',
  'charge.partial_canceled': 'refund_sync',
};

export function interpretPagarmeEvent(type: string, data: unknown): InterpretedEvent | null {
  const payload = asRecord(data);
  if (type in ORDER_EVENTS) {
    const providerOrderId = asString(payload.id);
    return providerOrderId ? { providerOrderId, claim: ORDER_EVENTS[type]! } : null;
  }
  if (type in CHARGE_EVENTS) {
    const providerOrderId = asString(asRecord(payload.order).id);
    return providerOrderId ? { providerOrderId, claim: CHARGE_EVENTS[type]! } : null;
  }
  return null;
}

/** The money the provider says it returned, across the charges of the order. */
export const providerRefundedCents = (order: ProviderOrder): number => order.charges.reduce((sum, charge) => sum + charge.canceledAmountCents, 0);

/** Returns the status to apply, or null when the provider's state does not support the event's claim. */
export function confirmClaim(claim: InterpretedEvent['claim'], order: ProviderOrder): PaymentStatus | null {
  switch (claim) {
    case 'paid':
      return order.status === 'paid' ? 'paid' : null;
    case 'failed':
      return order.status === 'failed' ? 'failed' : null;
    case 'canceled':
      return order.status === 'canceled' ? 'canceled' : null;
    case 'refund_sync': {
      const refunded = providerRefundedCents(order);
      if (refunded <= 0) return null;
      const paid = order.charges.reduce((sum, charge) => sum + charge.paidAmountCents, 0);
      return refunded >= paid ? 'refunded' : 'partially_refunded';
    }
  }
}
