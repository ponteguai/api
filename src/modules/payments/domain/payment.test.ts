import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { confirmClaim, interpretPagarmeEvent, nextPaymentStatus, type ProviderCharge, type ProviderOrder } from './payment';

const charge = (over: Partial<ProviderCharge> = {}): ProviderCharge => ({
  id: 'ch_1', status: 'paid', paymentMethod: 'credit_card', amountCents: 100, paidAmountCents: 100, canceledAmountCents: 0, ...over,
});
const order = (over: Partial<ProviderOrder> = {}): ProviderOrder => ({
  id: 'or_1', code: 'abc', status: 'paid', amountCents: 100, charges: [charge()], ...over,
});

describe('payment status transitions', () => {
  it('never regresses a paid payment, except into the refund states, which only advance', () => {
    assert.equal(nextPaymentStatus('paid', 'failed'), 'paid');
    assert.equal(nextPaymentStatus('paid', 'canceled'), 'paid');
    assert.equal(nextPaymentStatus('paid', 'refunded'), 'refunded');
    assert.equal(nextPaymentStatus('paid', 'partially_refunded'), 'partially_refunded');
    assert.equal(nextPaymentStatus('partially_refunded', 'paid'), 'partially_refunded');
    assert.equal(nextPaymentStatus('partially_refunded', 'refunded'), 'refunded');
    assert.equal(nextPaymentStatus('refunded', 'partially_refunded'), 'refunded');
    assert.equal(nextPaymentStatus('refunded', 'paid'), 'refunded');
  });

  it('lets failed or canceled attempts be retried into paid', () => {
    assert.equal(nextPaymentStatus('pending', 'failed'), 'failed');
    assert.equal(nextPaymentStatus('failed', 'paid'), 'paid');
    assert.equal(nextPaymentStatus('canceled', 'paid'), 'paid');
  });
});

describe('interpretPagarmeEvent', () => {
  it('reads the order id from order events and from charge events', () => {
    assert.deepEqual(interpretPagarmeEvent('order.paid', { id: 'or_1' }), { providerOrderId: 'or_1', claim: 'paid' });
    assert.deepEqual(interpretPagarmeEvent('charge.refunded', { id: 'ch_1', order: { id: 'or_2' } }), {
      providerOrderId: 'or_2',
      claim: 'refund_sync',
    });
    assert.deepEqual(interpretPagarmeEvent('charge.partial_canceled', { id: 'ch_1', order: { id: 'or_2' } }), {
      providerOrderId: 'or_2',
      claim: 'refund_sync',
    });
  });

  it('ignores unknown events and malformed payloads', () => {
    assert.equal(interpretPagarmeEvent('customer.created', { id: 'cus_1' }), null);
    assert.equal(interpretPagarmeEvent('order.paid', null), null);
    assert.equal(interpretPagarmeEvent('order.paid', { id: 123 }), null);
    assert.equal(interpretPagarmeEvent('charge.paid', { id: 'ch_1' }), null);
  });
});

describe('confirmClaim', () => {
  it('accepts a claim only when the provider state agrees', () => {
    assert.equal(confirmClaim('paid', order()), 'paid');
    assert.equal(confirmClaim('paid', order({ status: 'pending' })), null);
    assert.equal(confirmClaim('failed', order({ status: 'failed' })), 'failed');
    assert.equal(confirmClaim('canceled', order({ status: 'paid' })), null);
    assert.equal(confirmClaim('refund_sync', order({ charges: [charge({ canceledAmountCents: 100 })] })), 'refunded');
    assert.equal(confirmClaim('refund_sync', order({ charges: [charge({ canceledAmountCents: 40 })] })), 'partially_refunded');
    assert.equal(confirmClaim('refund_sync', order()), null);
  });
});
