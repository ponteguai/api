import type { SecretVault } from '../../../../shared/application/secret-vault.port';
import { GatewayError, GatewayRejectedError } from '../../../../shared/domain/errors';
import type { InMemoryOrders } from '../../../orders/application/testing/in-memory';
import { Order } from '../../../orders/domain/order';
import type { GatewayCredentialRecord } from '../../domain/gateway-credentials';
import type { Payment, ProviderOrder } from '../../domain/payment';
import type { Refund } from '../../domain/refund';
import type {
  GatewayCredentialRepository,
  PaymentGateway,
  PaymentRepository,
  RefundChargeRequest,
  RefundChargeResult,
  RefundNotice,
  RefundNotifier,
  RefundRepository,
} from '../ports';

export class InMemoryPayments implements PaymentRepository {
  readonly rows: Payment[] = [];
  insert(payment: Payment) {
    this.rows.push(payment);
    return Promise.resolve();
  }
  update(payment: Payment) {
    const index = this.rows.findIndex((row) => row.id === payment.id);
    this.rows[index] = payment;
    return Promise.resolve();
  }
  findLatestForOrder(orderId: string) {
    return Promise.resolve([...this.rows].reverse().find((row) => row.orderId === orderId) ?? null);
  }
  listForOrder(orderId: string) {
    return Promise.resolve(this.rows.filter((row) => row.orderId === orderId));
  }
}

export class InMemoryRefunds implements RefundRepository {
  readonly rows: Refund[] = [];
  constructor(private readonly orders: InMemoryOrders) {}
  insert(refund: Refund) {
    if (this.rows.some((row) => row.orderId === refund.orderId && row.idempotencyKey === refund.idempotencyKey)) return Promise.reject(new Error('duplicate idempotency key'));
    this.rows.push({ ...refund });
    return Promise.resolve();
  }
  save(refund: Refund) {
    const index = this.rows.findIndex((row) => row.id === refund.id);
    this.rows[index] = { ...refund };
    return Promise.resolve();
  }
  findByKey(orderId: string, key: string) {
    return Promise.resolve(this.rows.find((row) => row.orderId === orderId && row.idempotencyKey === key) ?? null);
  }
  findById(id: string) {
    return Promise.resolve(this.rows.find((row) => row.id === id) ?? null);
  }
  listForOrder(orderId: string) {
    return Promise.resolve(this.rows.filter((row) => row.orderId === orderId).reverse());
  }
  async addToOrderRefunded(orderId: string, amountCents: number) {
    const snapshot = (await this.orders.findById(orderId))!.toSnapshot();
    if (snapshot.refundedCents + amountCents > snapshot.totalCents) throw new Error('would exceed the total');
    snapshot.refundedCents += amountCents;
    this.orders.orders.set(orderId, Order.rehydrate(snapshot));
    return snapshot.refundedCents;
  }
}

export class InMemoryCredentials implements GatewayCredentialRepository {
  readonly rows: GatewayCredentialRecord[] = [];
  upsert(record: GatewayCredentialRecord) {
    const index = this.rows.findIndex((row) => row.storeId === record.storeId && row.provider === record.provider);
    if (index >= 0) this.rows[index] = record;
    else this.rows.push(record);
    return Promise.resolve();
  }
  find(storeId: string, provider: string) {
    return Promise.resolve(this.rows.find((row) => row.storeId === storeId && row.provider === provider) ?? null);
  }
  findForWebhook(storeId: string, provider: string) {
    return this.find(storeId, provider);
  }
}

export const plainVault: SecretVault = {
  encrypt: (plaintext) => Promise.resolve(`enc:${plaintext}`),
  decrypt: (ciphertext) => Promise.resolve(ciphertext.replace(/^enc:/, '')),
};

export class RecordingRefundNotifier implements RefundNotifier {
  notices: RefundNotice[] = [];
  refundSucceeded(notice: RefundNotice) {
    this.notices.push(notice);
  }
}

/** A Pagar.me stand-in that keeps charges and applies `refundCharge` the way the real API answers. */
export class FakePaymentGateway implements PaymentGateway {
  providerOrder: ProviderOrder | null = null;
  refundCalls: { secretKey: string; chargeId: string; request: RefundChargeRequest }[] = [];
  /** What the next cancellation does: apply it, answer "pending", refuse, or fail as unreachable (optionally after applying it). */
  nextRefund: 'apply' | 'pending' | 'reject' | 'unreachable' | 'unreachable_but_applied' = 'apply';
  getOrderFails = false;

  createPaymentLink(): Promise<{ providerLinkId: string; url: string }> {
    return Promise.reject(new Error('not used'));
  }

  getOrder(): Promise<ProviderOrder> {
    if (this.getOrderFails) return Promise.reject(new GatewayError('Pagar.me is unavailable'));
    return Promise.resolve(structuredClone(this.providerOrder!));
  }

  refundCharge(secretKey: string, chargeId: string, request: RefundChargeRequest): Promise<RefundChargeResult> {
    this.refundCalls.push({ secretKey, chargeId, request });
    const charge = this.providerOrder!.charges.find((candidate) => candidate.id === chargeId)!;
    if (this.nextRefund === 'reject') return Promise.reject(new GatewayRejectedError('Pagar.me rejected the request: charge cannot be canceled'));
    if (this.nextRefund === 'unreachable') return Promise.reject(new GatewayError('Pagar.me did not answer'));
    if (this.nextRefund === 'pending') return Promise.resolve({ chargeStatus: 'processing', canceledAmountCents: null, lastTransactionStatus: 'pending_refund' });
    charge.canceledAmountCents += request.amountCents;
    if (this.nextRefund === 'unreachable_but_applied') return Promise.reject(new GatewayError('Pagar.me did not answer'));
    return Promise.resolve({
      chargeStatus: charge.canceledAmountCents >= charge.paidAmountCents ? 'canceled' : 'partial_canceled',
      canceledAmountCents: charge.canceledAmountCents,
      lastTransactionStatus: 'refunded',
    });
  }
}
