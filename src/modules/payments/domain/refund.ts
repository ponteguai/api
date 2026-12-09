import { BusinessRuleError, ValidationError } from '../../../shared/domain/errors';
import { optionalText } from '../../../shared/domain/validation';
import type { PaymentStatus, ProviderCharge } from './payment';

export const REFUND_REASONS = ['customer_request', 'duplicate', 'fraud', 'out_of_stock', 'other'] as const;
export type RefundReason = (typeof REFUND_REASONS)[number];
export type RefundStatus = 'pending' | 'succeeded' | 'failed';
/** gateway: sent to the payment gateway; manual: returned by hand elsewhere; external: seen at the gateway, not requested here. */
export type RefundSource = 'gateway' | 'manual' | 'external';

export interface Refund {
  id: string;
  tenantId: string;
  orderId: string;
  chargeRef: string | null;
  amountCents: number;
  reason: RefundReason;
  note: string | null;
  status: RefundStatus;
  source: RefundSource;
  gatewayRef: string | null;
  failureCode: string | null;
  failureMessage: string | null;
  idempotencyKey: string;
  requestedBy: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface RefundRequest {
  /** Omitted = everything that is still refundable. */
  amountCents: number | null;
  reason: RefundReason;
  note: string | null;
  /** The money was (or will be) returned outside the gateway: records it without calling the gateway. */
  manual: boolean;
}

const KEY_RE = /^[A-Za-z0-9._:-]{8,128}$/;

export function parseIdempotencyKey(value: unknown): string {
  if (typeof value !== 'string' || !KEY_RE.test(value)) {
    throw new ValidationError('the Idempotency-Key header is required: 8-128 characters (letters, digits, . _ : -), unique per refund attempt');
  }
  return value;
}

export function parseRefundRequest(input: { amountCents?: unknown; reason?: unknown; note?: unknown; manual?: unknown }): RefundRequest {
  if (input.amountCents !== undefined && input.amountCents !== null) {
    if (typeof input.amountCents !== 'number' || !Number.isSafeInteger(input.amountCents) || input.amountCents <= 0) {
      throw new ValidationError('amountCents must be a positive integer (centavos)');
    }
  }
  if (typeof input.reason !== 'string' || !(REFUND_REASONS as readonly string[]).includes(input.reason)) {
    throw new ValidationError(`reason must be one of: ${REFUND_REASONS.join(', ')}`);
  }
  if (input.manual !== undefined && typeof input.manual !== 'boolean') throw new ValidationError('manual must be true or false');
  return {
    amountCents: typeof input.amountCents === 'number' ? input.amountCents : null,
    reason: input.reason as RefundReason,
    note: optionalText(input.note, 'note', 500),
    manual: input.manual === true,
  };
}

/** How much more of the order can still be sent back: what is paid minus what is returned or being returned. */
export function remainingRefundable(order: { totalCents: number; refundedCents: number }, pendingCents: number): number {
  return Math.max(0, order.totalCents - order.refundedCents - pendingCents);
}

export function resolveAmount(request: RefundRequest, remaining: number): number {
  if (remaining <= 0) throw new BusinessRuleError('nothing is left to refund on this order');
  const amount = request.amountCents ?? remaining;
  if (amount > remaining) {
    throw new BusinessRuleError(`the refund (${amount}) is more than what is still refundable on this order (${remaining} centavos)`);
  }
  return amount;
}

export function paymentStatusAfterRefund(order: { totalCents: number }, refundedCents: number): Extract<PaymentStatus, 'partially_refunded' | 'refunded'> {
  return refundedCents >= order.totalCents ? 'refunded' : 'partially_refunded';
}

/** Pagar.me's `reason` field takes numeric cancellation codes; only fraud has a documented one worth sending. */
export const gatewayReasonCode = (reason: RefundReason): string | undefined => (reason === 'fraud' ? '4352' : undefined);

/** Payment methods whose refund can be requested through the charge cancellation endpoint. Boleto needs bank data of the payer. */
export const GATEWAY_REFUNDABLE_METHODS = ['credit_card', 'debit_card', 'pix'] as const;

/** The paid charge to refund: the one the provider says was paid and still has something to return. */
export function pickRefundableCharge(charges: readonly ProviderCharge[], amountCents: number): ProviderCharge | null {
  const candidates = charges.filter((charge) => charge.paidAmountCents > 0 && charge.status !== 'failed');
  return candidates.find((charge) => charge.paidAmountCents - charge.canceledAmountCents >= amountCents) ?? candidates[0] ?? null;
}

export interface GatewayRefundCall {
  /** Charge as read right before the call. */
  before: ProviderCharge;
  amountCents: number;
  /** The charge as returned by the cancellation call. */
  after: { status: string | null; canceledAmountCents: number | null; lastTransactionStatus: string | null };
}

/**
 * What the cancellation response means. Cards answer synchronously (`refunded`); Pix and boleto may answer `pending_refund`
 * and confirm later through a webhook; anything unrecognised stays pending so the webhook decides instead of guessing.
 */
export function interpretRefundCall(call: GatewayRefundCall): 'succeeded' | 'pending' | 'failed' {
  const transaction = call.after.lastTransactionStatus?.toLowerCase() ?? '';
  if (/pending|waiting|processing/.test(transaction)) return 'pending';
  if (/error|fail|refus|denied/.test(transaction)) return 'failed';
  const canceled = call.after.canceledAmountCents;
  if (canceled !== null && canceled >= call.before.canceledAmountCents + call.amountCents) return 'succeeded';
  if (/refunded|canceled/.test(transaction)) return 'succeeded';
  return 'pending';
}

/** Refund failures that are the buyer's/operator's to fix rather than outages; stored with the refund and replayed on retries. */
export const FAILURE = {
  notSupported: 'refund_not_supported',
  noCharge: 'no_refundable_charge',
  gateway: 'gateway_error',
  rejected: 'gateway_rejected',
  /** A platform admin closed a refund stuck in `pending` as failed (the note is kept as the failure message). */
  adminResolved: 'admin_resolved',
} as const;
