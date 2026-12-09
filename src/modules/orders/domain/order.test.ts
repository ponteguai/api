import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { BusinessRuleError, NotFoundError, ValidationError } from '../../../shared/domain/errors';
import { Order } from './order';

const NOW = new Date('2026-01-01T00:00:00Z');
let counter = 0;
const nextId = () => `id-${++counter}`;

function paidOrder(): { order: Order; itemA: string; itemB: string } {
  const order = Order.create(
    {
      id: 'order-1',
      tenantId: 't',
      storeId: 's',
      customerId: 'c',
      items: [
        { productId: 'p1', description: 'Phone', quantity: 10, unitPriceCents: 100_000 },
        { productId: null, description: 'Custom item', quantity: 3, unitPriceCents: 2_500 },
      ],
    },
    nextId,
    NOW,
  );
  order.markPaid(NOW);
  const [a, b] = order.toSnapshot().items;
  return { order, itemA: a!.id, itemB: b!.id };
}

beforeEach(() => {
  counter = 0;
});

describe('Order.create', () => {
  it('is a live order unless told otherwise, and an order placed in test mode keeps that flag through every change', () => {
    const items = [{ productId: null, description: 'Item', quantity: 1, unitPriceCents: 1_000 }];
    const live = Order.create({ id: 'o1', tenantId: 't', storeId: 's', customerId: 'c', items }, nextId, NOW);
    const test = Order.create({ id: 'o2', tenantId: 't', storeId: 's', customerId: 'c', items, isTest: true }, nextId, NOW);
    assert.equal(live.toSnapshot().isTest, false);
    assert.equal(test.toSnapshot().isTest, true);

    test.markPaid(NOW);
    test.updateDetails({ notes: 'x' }, NOW);
    test.addShipment({ id: 'sh1', allocations: [{ orderItemId: test.toSnapshot().items[0]!.id, quantity: 1 }] }, NOW);
    assert.equal(Order.rehydrate(test.toSnapshot()).toSnapshot().isTest, true);
    assert.equal(test.toSnapshot().isTest, true);
  });

  it('computes the total and starts pending payment', () => {
    const { order } = paidOrder();
    const snapshot = order.toSnapshot();
    assert.equal(snapshot.totalCents, 10 * 100_000 + 3 * 2_500);
    assert.equal(snapshot.items.length, 2);
  });

  it('rejects empty orders, bad quantities and bad prices', () => {
    const base = { id: 'o', tenantId: 't', storeId: 's', customerId: 'c' };
    assert.throws(() => Order.create({ ...base, items: [] }, nextId, NOW), ValidationError);
    const item = { productId: null, description: 'x', quantity: 1, unitPriceCents: 1 };
    assert.throws(() => Order.create({ ...base, items: [{ ...item, quantity: 0 }] }, nextId, NOW), ValidationError);
    assert.throws(() => Order.create({ ...base, items: [{ ...item, quantity: 1.5 }] }, nextId, NOW), ValidationError);
    assert.throws(() => Order.create({ ...base, items: [{ ...item, unitPriceCents: -1 }] }, nextId, NOW), ValidationError);
    assert.throws(
      () => Order.create({ ...base, items: [{ ...item, quantity: 2, unitPriceCents: Number.MAX_SAFE_INTEGER }] }, nextId, NOW),
      ValidationError,
    );
  });
});

describe('payment and cancellation', () => {
  it('only pending orders can be marked as paid', () => {
    const { order } = paidOrder();
    assert.throws(() => order.markPaid(NOW), BusinessRuleError);
  });

  it('does not allow shipments before payment', () => {
    const order = Order.create(
      { id: 'o', tenantId: 't', storeId: 's', customerId: 'c', items: [{ productId: null, description: 'x', quantity: 1, unitPriceCents: 1 }] },
      nextId,
      NOW,
    );
    const item = order.toSnapshot().items[0]!;
    assert.throws(() => order.addShipment({ id: 's1', allocations: [{ orderItemId: item.id, quantity: 1 }] }, NOW), BusinessRuleError);
  });

  it('cancels an order and its pending shipments, but not once shipments are in progress', () => {
    const { order, itemA } = paidOrder();
    order.addShipment({ id: 's1', allocations: [{ orderItemId: itemA, quantity: 2 }] }, NOW);
    order.cancel(NOW);
    assert.equal(order.status, 'cancelled');
    assert.equal(order.toSnapshot().shipments[0]!.status, 'cancelled');

    const second = paidOrder();
    second.order.addShipment({ id: 's2', allocations: [{ orderItemId: second.itemA, quantity: 2 }], carrier: 'Correios' }, NOW);
    second.order.updateShipment('s2', { status: 'posted' }, NOW);
    assert.throws(() => second.order.cancel(NOW), BusinessRuleError);
  });
});

describe('shipment allocation', () => {
  it('splits one order across several shipments', () => {
    const { order, itemA, itemB } = paidOrder();
    order.addShipment({ id: 's1', allocations: [{ orderItemId: itemA, quantity: 6 }], carrier: 'Correios' }, NOW);
    order.addShipment(
      { id: 's2', allocations: [{ orderItemId: itemA, quantity: 4 }, { orderItemId: itemB, quantity: 3 }], carrier: 'Jadlog' },
      NOW,
    );
    assert.equal(order.status, 'in_fulfillment');
    assert.equal(order.remainingQuantity(itemA), 0);
    assert.equal(order.remainingQuantity(itemB), 0);
  });

  it('rejects over-allocation, duplicates, unknown items and bad quantities', () => {
    const { order, itemA } = paidOrder();
    order.addShipment({ id: 's1', allocations: [{ orderItemId: itemA, quantity: 8 }] }, NOW);
    assert.throws(() => order.addShipment({ id: 's2', allocations: [{ orderItemId: itemA, quantity: 3 }] }, NOW), BusinessRuleError);
    assert.throws(
      () => order.addShipment({ id: 's3', allocations: [{ orderItemId: itemA, quantity: 1 }, { orderItemId: itemA, quantity: 1 }] }, NOW),
      ValidationError,
    );
    assert.throws(() => order.addShipment({ id: 's4', allocations: [{ orderItemId: 'nope', quantity: 1 }] }, NOW), NotFoundError);
    assert.throws(() => order.addShipment({ id: 's5', allocations: [{ orderItemId: itemA, quantity: 0 }] }, NOW), ValidationError);
    assert.throws(() => order.addShipment({ id: 's6', allocations: [] }, NOW), ValidationError);
    assert.equal(order.toSnapshot().shipments.length, 1, 'failed attempts must not leave partial shipments');
  });

  it('releases quantity when a shipment is cancelled', () => {
    const { order, itemA } = paidOrder();
    order.addShipment({ id: 's1', allocations: [{ orderItemId: itemA, quantity: 10 }] }, NOW);
    assert.equal(order.remainingQuantity(itemA), 0);
    order.updateShipment('s1', { status: 'cancelled' }, NOW);
    assert.equal(order.remainingQuantity(itemA), 10);
    assert.equal(order.status, 'paid');
  });
});

describe('shipment tracking', () => {
  function withShipment() {
    const ctx = paidOrder();
    ctx.order.addShipment({ id: 's1', allocations: [{ orderItemId: ctx.itemA, quantity: 10 }] }, NOW);
    return ctx;
  }

  it('stores manual tracking data', () => {
    const { order } = withShipment();
    const shipment = order.updateShipment(
      's1',
      { carrier: 'Correios', trackingCode: 'AB123456789BR', estimatedDeliveryDate: '2026-02-10', contactName: 'Maria', contactPhone: '+55 45 99999-0000' },
      NOW,
    );
    assert.equal(shipment.trackingCode, 'AB123456789BR');
    assert.equal(shipment.estimatedDeliveryDate, '2026-02-10');
  });

  it('clears fields with null and leaves untouched ones with undefined', () => {
    const { order } = withShipment();
    order.updateShipment('s1', { carrier: 'Correios', trackingCode: 'AB123456789BR' }, NOW);
    const shipment = order.updateShipment('s1', { trackingCode: null }, NOW);
    assert.equal(shipment.trackingCode, null);
    assert.equal(shipment.carrier, 'Correios');
  });

  it('validates tracking code, date and phone without mutating on failure', () => {
    const { order } = withShipment();
    assert.throws(() => order.updateShipment('s1', { trackingCode: 'a b' }, NOW), ValidationError);
    assert.throws(() => order.updateShipment('s1', { estimatedDeliveryDate: '2026-02-31' }, NOW), ValidationError);
    assert.throws(() => order.updateShipment('s1', { estimatedDeliveryDate: '10/02/2026' }, NOW), ValidationError);
    assert.throws(() => order.updateShipment('s1', { contactPhone: 'call me' }, NOW), ValidationError);
    assert.throws(() => order.updateShipment('s1', { carrier: 'Jadlog', status: 'delivered' }, NOW), BusinessRuleError);
    const snapshot = order.toSnapshot().shipments[0]!;
    assert.equal(snapshot.carrier, null, 'rejected patch must not be partially applied');
    assert.equal(snapshot.status, 'pending');
  });

  it('enforces the status machine and requires a carrier to post', () => {
    const { order } = withShipment();
    assert.throws(() => order.updateShipment('s1', { status: 'posted' }, NOW), BusinessRuleError);
    order.updateShipment('s1', { carrier: 'Jadlog', status: 'posted' }, NOW);
    order.updateShipment('s1', { status: 'in_transit' }, NOW);
    assert.throws(() => order.updateShipment('s1', { status: 'pending' }, NOW), BusinessRuleError);
    assert.throws(() => order.updateShipment('missing', { notes: 'x' }, NOW), NotFoundError);
  });

  it('completes the order only when everything is allocated and delivered', () => {
    const { order, itemA, itemB } = paidOrder();
    order.addShipment({ id: 's1', allocations: [{ orderItemId: itemA, quantity: 10 }], carrier: 'Correios' }, NOW);
    order.updateShipment('s1', { status: 'posted' }, NOW);
    order.updateShipment('s1', { status: 'delivered' }, NOW);
    assert.equal(order.status, 'in_fulfillment', 'item B is still unallocated');

    order.addShipment({ id: 's2', allocations: [{ orderItemId: itemB, quantity: 3 }], carrier: 'Jadlog' }, NOW);
    assert.equal(order.status, 'in_fulfillment');
    order.updateShipment('s2', { status: 'posted' }, NOW);
    order.updateShipment('s2', { status: 'delivered' }, NOW);
    assert.equal(order.status, 'completed');
    assert.throws(() => order.updateShipment('s2', { notes: 'late' }, NOW), BusinessRuleError);
  });

  it('snapshots are isolated from the aggregate', () => {
    const { order } = withShipment();
    order.toSnapshot().shipments[0]!.status = 'delivered';
    assert.equal(order.toSnapshot().shipments[0]!.status, 'pending');
  });
});
