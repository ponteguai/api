import { randomUUID } from 'node:crypto';
import type { SecretVault } from '../../../shared/application/secret-vault.port';
import type { TenantTransactionRunner } from '../../../shared/application/tenant-transaction-runner.port';
import {
  BusinessRuleError,
  ConflictError,
  GatewayError,
  GatewayRejectedError,
  NotFoundError,
  RefundNotSupportedError,
  ValidationError,
} from '../../../shared/domain/errors';
import { assertUuid, requireText } from '../../../shared/domain/validation';
import { NO_AUDIT, type AuditLogger } from '../../audit/application/audit';
import { AUDIT_ACTIONS } from '../../audit/domain/audit';
import type { OrderRepository } from '../../orders/application/ports';
import type { OrderSnapshot } from '../../orders/domain/order';
import { nextPaymentStatus, providerRefundedCents, type Payment, type ProviderCharge, type ProviderOrder } from '../domain/payment';
import {
  FAILURE,
  GATEWAY_REFUNDABLE_METHODS,
  gatewayReasonCode,
  interpretRefundCall,
  parseIdempotencyKey,
  parseRefundRequest,
  paymentStatusAfterRefund,
  pickRefundableCharge,
  remainingRefundable,
  resolveAmount,
  type Refund,
  type RefundRequest,
} from '../domain/refund';
import {
  NO_REFUND_NOTIFICATIONS,
  type GatewayCredentialRepository,
  type PaymentGateway,
  type PaymentRepository,
  type RefundNotifier,
  type RefundRepository,
} from './ports';
import { secretPurpose } from './use-cases';

interface Clock {
  newId: () => string;
  now: () => Date;
}
const defaultClock: Clock = { newId: randomUUID, now: () => new Date() };

const PAID_STATUSES: Payment['status'][] = ['paid', 'partially_refunded', 'refunded'];

/** The error a stored failure stands for, so replaying a failed attempt answers exactly like the first call did. */
export function errorForFailedRefund(refund: Refund): Error {
  const message = refund.failureMessage ?? 'the refund failed';
  switch (refund.failureCode) {
    case FAILURE.notSupported:
      return new RefundNotSupportedError(message);
    case FAILURE.noCharge:
    case FAILURE.adminResolved:
      return new BusinessRuleError(message);
    case FAILURE.rejected:
      return new GatewayRejectedError(message);
    default:
      return new GatewayError(message);
  }
}

/** Marks what the order and its payment look like after `amountCents` was returned. Runs inside the caller's transaction. */
export async function applySucceeded(
  deps: { refunds: RefundRepository; payments: PaymentRepository },
  order: { id: string; totalCents: number },
  amountCents: number,
  now: Date,
): Promise<number> {
  const refundedCents = await deps.refunds.addToOrderRefunded(order.id, amountCents, now);
  const payment = (await deps.payments.listForOrder(order.id)).find((candidate) => PAID_STATUSES.includes(candidate.status));
  if (payment) {
    const next = nextPaymentStatus(payment.status, paymentStatusAfterRefund(order, refundedCents));
    if (next !== payment.status) await deps.payments.update({ ...payment, status: next, updatedAt: now });
  }
  return refundedCents;
}

interface GatewayOutcome {
  status: 'succeeded' | 'pending' | 'failed';
  chargeRef: string | null;
  failure: { code: string; message: string } | null;
}

type Reserved =
  | { kind: 'replay'; refund: Refund }
  | { kind: 'done'; refund: Refund }
  | { kind: 'send'; refund: Refund; secretKey: string; providerOrderId: string };

export interface RefundActor {
  userId: string | null;
}

export interface RefundResult {
  refund: Refund;
  /** True when the Idempotency-Key had been used before: nothing new happened. */
  replayed: boolean;
}

/**
 * Refunds (part of) a paid order. In three steps so the gateway call never holds a database lock:
 * 1. under the order's row lock, the refund is validated and recorded as `pending`, which reserves its amount (two
 *    concurrent requests can never refund more than was paid);
 * 2. the tenant's Pagar.me is asked to cancel (part of) the paid charge;
 * 3. under the lock again, the outcome is stored and, when the money went back, the order's refunded amount and its
 *    payment status change in that same transaction.
 * An unclear outcome (timeout) is verified by reading the charge back; if that fails too, the refund stays `pending` and the
 * gateway's `charge.refunded` / `charge.partial_canceled` webhook settles it.
 */
export class RequestRefund {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly orders: OrderRepository,
    private readonly credentials: GatewayCredentialRepository,
    private readonly payments: PaymentRepository,
    private readonly refunds: RefundRepository,
    private readonly gateway: PaymentGateway,
    private readonly vault: SecretVault,
    private readonly notifier: RefundNotifier = NO_REFUND_NOTIFICATIONS,
    private readonly clock: Clock = defaultClock,
    private readonly audit: AuditLogger = NO_AUDIT,
  ) {}

  async execute(tenantId: string, actor: RefundActor, orderId: string, idempotencyKey: unknown, input: Record<string, unknown>): Promise<RefundResult> {
    assertUuid(orderId, 'orderId');
    const key = parseIdempotencyKey(idempotencyKey);
    const request = parseRefundRequest(input);

    const reserved = await this.reserve(tenantId, actor, orderId, key, request);
    if (reserved.kind === 'replay') {
      if (reserved.refund.status === 'failed') throw errorForFailedRefund(reserved.refund);
      return { refund: reserved.refund, replayed: true };
    }
    if (reserved.kind === 'done') {
      this.notifier.refundSucceeded({ tenantId, orderId, refund: reserved.refund });
      return { refund: reserved.refund, replayed: false };
    }

    const outcome = await this.sendToGateway(reserved.secretKey, reserved.providerOrderId, reserved.refund, request);
    const settled = await this.settle(tenantId, orderId, reserved.refund.id, outcome);
    if (settled.status === 'succeeded') this.notifier.refundSucceeded({ tenantId, orderId, refund: settled });
    if (settled.status === 'failed') throw errorForFailedRefund(settled);
    return { refund: settled, replayed: false };
  }

  private reserve(tenantId: string, actor: RefundActor, orderId: string, key: string, request: RefundRequest): Promise<Reserved> {
    return this.runner.run(tenantId, async (): Promise<Reserved> => {
      const order = await this.orders.findById(orderId, { forUpdate: true });
      if (!order) throw new NotFoundError('Order', orderId);

      const existing = await this.refunds.findByKey(orderId, key);
      if (existing) {
        const sameAmount = request.amountCents === null || request.amountCents === existing.amountCents;
        if (!sameAmount || request.reason !== existing.reason || request.manual !== (existing.source === 'manual')) {
          throw new ConflictError('this Idempotency-Key was already used for a different refund: use a new key for a new refund');
        }
        return { kind: 'replay', refund: existing };
      }

      const snapshot = order.toSnapshot();
      if (!snapshot.paidAt) throw new BusinessRuleError('only paid orders can be refunded');
      const history = await this.refunds.listForOrder(orderId);
      const pendingCents = history.filter((refund) => refund.status === 'pending').reduce((sum, refund) => sum + refund.amountCents, 0);
      const amountCents = resolveAmount(request, remainingRefundable(snapshot, pendingCents));
      const now = this.clock.now();
      const base: Refund = {
        id: this.clock.newId(),
        tenantId,
        orderId,
        chargeRef: null,
        amountCents,
        reason: request.reason,
        note: request.note,
        status: 'pending',
        source: request.manual ? 'manual' : 'gateway',
        gatewayRef: null,
        failureCode: null,
        failureMessage: null,
        idempotencyKey: key,
        requestedBy: actor.userId,
        createdAt: now,
        updatedAt: now,
      };

      if (request.manual) {
        const refund: Refund = { ...base, status: 'succeeded' };
        await this.refunds.insert(refund);
        await applySucceeded({ refunds: this.refunds, payments: this.payments }, snapshot, amountCents, now);
        await this.auditRefund(AUDIT_ACTIONS.orderRefundRequested, snapshot.storeId, refund);
        await this.auditRefund(AUDIT_ACTIONS.orderRefundSucceeded, snapshot.storeId, refund);
        return { kind: 'done', refund };
      }

      const payment = (await this.payments.listForOrder(orderId)).find((candidate) => PAID_STATUSES.includes(candidate.status));
      if (!payment?.providerOrderId) {
        throw new RefundNotSupportedError('this order was not paid through the payment gateway: record the refund as manual ("manual": true)');
      }
      const credential = await this.credentials.find(snapshot.storeId, 'pagarme');
      if (!credential) throw new BusinessRuleError('configure the Pagar.me credentials of this store first');
      const secretKey = await this.vault.decrypt(credential.secretCiphertext, { tenantId, purpose: secretPurpose('pagarme', snapshot.storeId) });
      await this.refunds.insert(base);
      await this.auditRefund(AUDIT_ACTIONS.orderRefundRequested, snapshot.storeId, base);
      return { kind: 'send', refund: base, secretKey, providerOrderId: payment.providerOrderId };
    });
  }

  private auditRefund(action: (typeof AUDIT_ACTIONS)[keyof typeof AUDIT_ACTIONS], storeId: string, refund: Refund): Promise<void> {
    return this.audit.record({
      tenantId: refund.tenantId,
      storeId,
      action,
      entityType: 'refund',
      entityId: refund.id,
      summary: `Refund of ${refund.amountCents} centavos on order ${refund.orderId.slice(0, 8).toUpperCase()}: ${action.split('.').pop()}`,
      changes: {
        orderId: refund.orderId,
        amountCents: refund.amountCents,
        reason: refund.reason,
        status: refund.status,
        source: refund.source,
        manual: refund.source === 'manual',
        failureCode: refund.failureCode,
      },
    });
  }

  private async sendToGateway(secretKey: string, providerOrderId: string, refund: Refund, request: RefundRequest): Promise<GatewayOutcome> {
    const failed = (code: string, message: string, chargeRef: string | null = null): GatewayOutcome => ({ status: 'failed', chargeRef, failure: { code, message } });
    let charge: ProviderCharge | null = null;
    try {
      const providerOrder = await this.gateway.getOrder(secretKey, providerOrderId);
      charge = pickRefundableCharge(providerOrder.charges, refund.amountCents);
      if (!charge) return failed(FAILURE.noCharge, 'the payment gateway has no paid charge to refund for this order');
      if (!(GATEWAY_REFUNDABLE_METHODS as readonly (string | null)[]).includes(charge.paymentMethod)) {
        return failed(
          FAILURE.notSupported,
          `refunds of ${charge.paymentMethod ?? 'this'} payments cannot be requested through the gateway: refund the buyer at your bank and record it as manual ("manual": true)`,
          charge.id,
        );
      }
      const left = charge.paidAmountCents - charge.canceledAmountCents;
      if (refund.amountCents > left) return failed(FAILURE.rejected, `the gateway can only refund ${left} centavos more on this charge`, charge.id);

      const after = await this.gateway.refundCharge(secretKey, charge.id, { amountCents: refund.amountCents, reasonCode: gatewayReasonCode(request.reason) });
      const status = interpretRefundCall({
        before: charge,
        amountCents: refund.amountCents,
        after: { status: after.chargeStatus, canceledAmountCents: after.canceledAmountCents, lastTransactionStatus: after.lastTransactionStatus },
      });
      return status === 'failed' ? failed(FAILURE.rejected, 'the gateway did not complete the refund', charge.id) : { status, chargeRef: charge.id, failure: null };
    } catch (error) {
      if (error instanceof GatewayRejectedError) return failed(FAILURE.rejected, error.message, charge?.id ?? null);
      if (error instanceof GatewayError) {
        // Before a charge was picked nothing was asked of the gateway; after, the answer to the cancellation is unknown
        return charge ? this.verify(secretKey, providerOrderId, charge, refund.amountCents) : failed(FAILURE.gateway, error.message);
      }
      throw error;
    }
  }

  /** The cancellation call did not answer clearly: read the charge back to learn whether the money moved. */
  private async verify(secretKey: string, providerOrderId: string, before: ProviderCharge, amountCents: number): Promise<GatewayOutcome> {
    try {
      const providerOrder = await this.gateway.getOrder(secretKey, providerOrderId);
      const now = providerOrder.charges.find((candidate) => candidate.id === before.id);
      if (now && now.canceledAmountCents >= before.canceledAmountCents + amountCents) return { status: 'succeeded', chargeRef: before.id, failure: null };
      return { status: 'failed', chargeRef: before.id, failure: { code: FAILURE.gateway, message: 'the payment gateway did not answer the refund request; nothing was refunded, try again' } };
    } catch {
      return {
        status: 'pending',
        chargeRef: before.id,
        failure: { code: FAILURE.gateway, message: 'the payment gateway did not answer: the refund stays pending until the gateway confirms it' },
      };
    }
  }

  private settle(tenantId: string, orderId: string, refundId: string, outcome: GatewayOutcome): Promise<Refund> {
    return this.runner.run(tenantId, async () => {
      const order = await this.orders.findById(orderId, { forUpdate: true });
      const refund = await this.refunds.findById(refundId);
      if (!order || !refund) throw new NotFoundError('Refund', refundId);
      // The gateway webhook may have settled it while we were talking to the gateway
      if (refund.status !== 'pending') return refund;
      const now = this.clock.now();
      const updated: Refund = {
        ...refund,
        status: outcome.status,
        chargeRef: outcome.chargeRef,
        gatewayRef: outcome.status === 'failed' ? null : outcome.chargeRef,
        failureCode: outcome.failure?.code ?? null,
        failureMessage: outcome.failure ? outcome.failure.message.slice(0, 300) : null,
        updatedAt: now,
      };
      await this.refunds.save(updated);
      if (updated.status === 'succeeded') await applySucceeded({ refunds: this.refunds, payments: this.payments }, order.toSnapshot(), updated.amountCents, now);
      if (updated.status === 'succeeded') await this.auditRefund(AUDIT_ACTIONS.orderRefundSucceeded, order.toSnapshot().storeId, updated);
      if (updated.status === 'failed') await this.auditRefund(AUDIT_ACTIONS.orderRefundFailed, order.toSnapshot().storeId, updated);
      return updated;
    });
  }
}

export class ListOrderRefunds {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly orders: OrderRepository,
    private readonly refunds: RefundRepository,
  ) {}

  async execute(tenantId: string, orderId: string): Promise<Refund[]> {
    assertUuid(orderId, 'orderId');
    return this.runner.run(tenantId, async () => {
      if (!(await this.orders.findById(orderId))) throw new NotFoundError('Order', orderId);
      return this.refunds.listForOrder(orderId);
    });
  }
}

/**
 * Brings our refunds in line with what the gateway says it returned (webhook `charge.refunded` / `charge.partial_canceled`,
 * after the provider confirmed it): pending refunds are settled oldest first, and money returned directly at the gateway
 * (its dashboard) is recorded as an `external` refund. Idempotent: it works from the gateway's absolute total.
 * Must run inside the tenant transaction, with the order row locked.
 */
export class RefundReconciler {
  constructor(
    private readonly refunds: RefundRepository,
    private readonly payments: PaymentRepository,
    private readonly clock: Clock = defaultClock,
  ) {}

  /** Returns the refunds that became `succeeded` now. */
  async reconcile(order: OrderSnapshot, providerOrder: ProviderOrder): Promise<Refund[]> {
    const canceled = providerRefundedCents(providerOrder);
    const history = await this.refunds.listForOrder(order.id);
    const accounted = history.filter((refund) => refund.status === 'succeeded' && refund.source !== 'manual').reduce((sum, refund) => sum + refund.amountCents, 0);
    let delta = canceled - accounted;
    if (delta <= 0) return [];

    const now = this.clock.now();
    const settled: Refund[] = [];
    let applied = 0;
    const pending = history.filter((refund) => refund.status === 'pending' && refund.source === 'gateway').sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    for (const refund of pending) {
      if (refund.amountCents > delta) continue;
      const updated: Refund = { ...refund, status: 'succeeded', failureCode: null, failureMessage: null, updatedAt: now };
      await this.refunds.save(updated);
      settled.push(updated);
      delta -= refund.amountCents;
      applied += refund.amountCents;
    }

    // What is left was refunded at the gateway without going through this API
    const room = order.totalCents - order.refundedCents - applied;
    const external = Math.min(delta, room);
    if (external > 0) {
      const refund: Refund = {
        id: this.clock.newId(),
        tenantId: order.tenantId,
        orderId: order.id,
        chargeRef: providerOrder.charges.find((charge) => charge.canceledAmountCents > 0)?.id ?? null,
        amountCents: external,
        reason: 'other',
        note: 'Refunded directly at the payment gateway',
        status: 'succeeded',
        source: 'external',
        gatewayRef: providerOrder.id,
        failureCode: null,
        failureMessage: null,
        idempotencyKey: `external:${canceled}`,
        requestedBy: null,
        createdAt: now,
        updatedAt: now,
      };
      await this.refunds.insert(refund);
      settled.push(refund);
      applied += external;
    }

    if (applied > 0) await applySucceeded({ refunds: this.refunds, payments: this.payments }, order, applied, now);
    return settled;
  }
}

/** A gateway refund still `pending` after this long is considered stuck (the gateway never confirmed it). */
export const STUCK_REFUND_AFTER_MS = 15 * 60_000;
export const RESOLVE_OUTCOMES = ['succeeded', 'failed'] as const;
export type ResolveOutcome = (typeof RESOLVE_OUTCOMES)[number];

/**
 * Supported way out for a refund stuck in `pending` (the infra runbook case), used by platform admins after they checked
 * the gateway's dashboard by hand: nothing is read from the gateway here. Only a `pending` refund older than 15 minutes
 * moves, once: to `succeeded` (the order's refunded amount and payment status follow in the same transaction, under the
 * order's row lock, and the buyer is e-mailed) or to `failed` (the reserved amount is freed). A refund already in a
 * terminal state is never changed: asking for the outcome it already has is a no-op replay, the opposite is a conflict.
 * If the gateway later reports money returned, the webhook reconciler records it as an `external` refund.
 */
export class ResolveStuckRefund {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly orders: OrderRepository,
    private readonly payments: PaymentRepository,
    private readonly refunds: RefundRepository,
    private readonly notifier: RefundNotifier = NO_REFUND_NOTIFICATIONS,
    private readonly clock: Clock = defaultClock,
    private readonly audit: AuditLogger = NO_AUDIT,
  ) {}

  async execute(refundId: string, input: { outcome?: unknown; note?: unknown }): Promise<RefundResult> {
    assertUuid(refundId, 'refundId');
    if (typeof input.outcome !== 'string' || !(RESOLVE_OUTCOMES as readonly string[]).includes(input.outcome)) {
      throw new ValidationError(`outcome must be one of: ${RESOLVE_OUTCOMES.join(', ')}`);
    }
    const outcome = input.outcome as ResolveOutcome;
    const note = requireText(input.note, 'note', 3, 300);

    // The admin is outside every tenant: the refund is found in the system scope, then handled in its tenant's scope
    const located = await this.runner.runAsSystem(() => this.refunds.findById(refundId));
    if (!located) throw new NotFoundError('Refund', refundId);

    const result = await this.runner.run(located.tenantId, async (): Promise<RefundResult> => {
      const order = await this.orders.findById(located.orderId, { forUpdate: true });
      const refund = await this.refunds.findById(refundId);
      if (!order || !refund) throw new NotFoundError('Refund', refundId);
      if (refund.status !== 'pending') {
        if (refund.status === outcome) return { refund, replayed: true };
        throw new ConflictError(`the refund already ${refund.status === 'succeeded' ? 'succeeded' : 'failed'}: a finished refund is never changed`);
      }
      const now = this.clock.now();
      if (now.getTime() - refund.createdAt.getTime() < STUCK_REFUND_AFTER_MS) {
        throw new BusinessRuleError('the refund is not stuck yet: wait at least 15 minutes after it was requested for the gateway to confirm it');
      }

      const snapshot = order.toSnapshot();
      const updated: Refund =
        outcome === 'succeeded'
          ? { ...refund, status: 'succeeded', failureCode: null, failureMessage: null, updatedAt: now }
          : { ...refund, status: 'failed', failureCode: FAILURE.adminResolved, failureMessage: note, updatedAt: now };
      await this.refunds.save(updated);
      const refundedAfter =
        outcome === 'succeeded' ? await applySucceeded({ refunds: this.refunds, payments: this.payments }, snapshot, updated.amountCents, now) : snapshot.refundedCents;
      await this.audit.record({
        tenantId: updated.tenantId,
        storeId: snapshot.storeId,
        action: AUDIT_ACTIONS.adminRefundResolved,
        entityType: 'refund',
        entityId: updated.id,
        summary: `Platform admin closed the pending refund of ${updated.amountCents} centavos on order ${updated.orderId.slice(0, 8).toUpperCase()} as ${outcome}`,
        changes: {
          status: { before: 'pending', after: outcome },
          ...(updated.failureCode ? { failureCode: { before: null, after: updated.failureCode } } : {}),
          refundedCents: { before: snapshot.refundedCents, after: refundedAfter },
          amountCents: { after: updated.amountCents },
          orderId: { after: updated.orderId },
          resolutionNote: { after: note },
        },
      });
      return { refund: updated, replayed: false };
    });
    if (!result.replayed && result.refund.status === 'succeeded') {
      this.notifier.refundSucceeded({ tenantId: result.refund.tenantId, orderId: result.refund.orderId, refund: result.refund });
    }
    return result;
  }
}
