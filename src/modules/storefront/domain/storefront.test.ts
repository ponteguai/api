import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ValidationError } from '../../../shared/domain/errors';
import { Order } from '../../orders/domain/order';
import {
  assertHasContact,
  hashOrderAccessToken,
  isWellFormedOrderToken,
  newOrderAccessToken,
  priceCart,
  type CatalogEntry,
} from './cart';
import { toPublicOrder } from './public-order';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const entry = (productId: string, priceCents: number): CatalogEntry => ({
  productId, sku: 'S', name: `Produto ${productId.slice(0, 1)}`, description: null, brand: null, tags: [], imageUrls: [], priceCents,
});
const catalog = new Map([[A, entry(A, 10_000)], [B, entry(B, 2_550)]]);

describe('priceCart', () => {
  it('prices lines from the catalog and merges repeated products', () => {
    const cart = priceCart([{ productId: A, quantity: 2 }, { productId: B, quantity: 3 }, { productId: A, quantity: 1 }], catalog);
    assert.deepEqual(cart.lines.map((line) => [line.productId, line.quantity, line.lineTotalCents]), [
      [A, 3, 30_000],
      [B, 3, 7_650],
    ]);
    assert.equal(cart.totalCents, 37_650);
  });

  it('rejects empty carts, unknown products, bad quantities and oversized carts', () => {
    const bad: unknown[] = [
      [], 'x', null, [{ productId: 'nope', quantity: 1 }], [{ productId: A, quantity: 0 }], [{ productId: A, quantity: 1.5 }],
      [{ productId: A, quantity: '2' }], [{ productId: '33333333-3333-4333-8333-333333333333', quantity: 1 }],
      [{ productId: A, quantity: 600 }, { productId: A, quantity: 600 }], [null],
      Array.from({ length: 51 }, () => ({ productId: A, quantity: 1 })),
    ];
    for (const input of bad) assert.throws(() => priceCart(input, catalog), ValidationError, JSON.stringify(input)?.slice(0, 60));
  });

  it('ignores any price the caller tries to send', () => {
    const cart = priceCart([{ productId: A, quantity: 1, unitPriceCents: 1 } as never], catalog);
    assert.equal(cart.totalCents, 10_000);
  });
});

describe('order access tokens', () => {
  it('are unguessable, stored only as hashes, and strictly validated', () => {
    const { token, tokenHash } = newOrderAccessToken();
    assert.equal(token.length, 43);
    assert.equal(tokenHash, hashOrderAccessToken(token));
    assert.notEqual(newOrderAccessToken().token, token);
    assert.equal(isWellFormedOrderToken(token), true);
    for (const bad of ['', 'short', `${token}x`, `${token.slice(0, 42)}!`, 42, null]) assert.equal(isWellFormedOrderToken(bad), false);
  });
});

describe('checkout contact', () => {
  it('needs a phone or an email', () => {
    assertHasContact({ name: 'A', phone: '+55 45 99999-0000' });
    assertHasContact({ name: 'A', email: 'a@b.co' });
    assert.throws(() => assertHasContact({ name: 'A' }), ValidationError);
    assert.throws(() => assertHasContact({ name: 'A', email: '  ', phone: '' }), ValidationError);
  });
});

describe('toPublicOrder', () => {
  it('tells the buyer when it is a test order', () => {
    const make = (isTest: boolean) => Order.create({ id: 'abcdef12-0000-4000-8000-000000000000', tenantId: 't', storeId: 's', customerId: 'c', isTest, items: [{ productId: null, description: 'Lote', quantity: 1, unitPriceCents: 1_000 }] }, () => 'item-1', new Date('2026-01-01T00:00:00Z'));
    assert.equal(toPublicOrder(make(true).toSnapshot(), { name: 'Loja', slug: 'loja' }, null).isTest, true);
    assert.equal(toPublicOrder(make(false).toSnapshot(), { name: 'Loja', slug: 'loja' }, null).isTest, false);
  });

  it('says whether the store takes payments online (assumed when unknown)', () => {
    const snapshot = Order.create({ id: 'abcdef12-0000-4000-8000-000000000000', tenantId: 't', storeId: 's', customerId: 'c', items: [{ productId: null, description: 'Lote', quantity: 1, unitPriceCents: 1_000 }] }, () => 'item-1', new Date('2026-01-01T00:00:00Z')).toSnapshot();
    assert.equal(toPublicOrder(snapshot, { name: 'Loja', slug: 'loja', onlinePayments: false }, null).onlinePayments, false);
    assert.equal(toPublicOrder(snapshot, { name: 'Loja', slug: 'loja', onlinePayments: true }, null).onlinePayments, true);
    assert.equal(toPublicOrder(snapshot, { name: 'Loja', slug: 'loja' }, null).onlinePayments, true);
  });

  it('shows status, items and live shipments only', () => {
    const order = Order.create(
      { id: 'abcdef12-0000-4000-8000-000000000000', tenantId: 't', storeId: 's', customerId: 'c', notes: 'internal note',
        items: [{ productId: null, description: 'Lote', quantity: 5, unitPriceCents: 1_000 }] },
      (() => { let n = 0; return () => `item-${++n}`; })(),
      new Date('2026-01-01T00:00:00Z'),
    );
    order.markPaid(new Date());
    order.addShipment({ id: 'sh1', allocations: [{ orderItemId: 'item-1', quantity: 3 }], carrier: 'Correios', trackingCode: 'AB123456789BR', contactPhone: '+55 11 98888-7777' }, new Date());
    order.addShipment({ id: 'sh2', allocations: [{ orderItemId: 'item-1', quantity: 2 }] }, new Date());
    order.updateShipment('sh2', { status: 'cancelled' }, new Date());

    const view = toPublicOrder(order.toSnapshot(), { name: 'Loja', slug: 'loja' }, { status: 'pending', checkoutUrl: null });
    assert.equal(view.reference, 'ABCDEF12');
    assert.equal(view.shipments.length, 1, 'cancelled shipments are hidden');
    assert.deepEqual(view.shipments[0], {
      status: 'pending', carrier: 'Correios', trackingCode: 'AB123456789BR', trackingUrl: 'https://rastreamento.correios.com.br/app/index.php?objetos=AB123456789BR', estimatedDeliveryDate: null,
      items: [{ description: 'Lote', quantity: 3 }], events: [],
    });
    const json = JSON.stringify(view);
    for (const secret of ['internal note', '98888', 'tenantId', 'customerId', 'storeId']) assert.ok(!json.includes(secret), `leaked ${secret}`);
  });

  it('adds the timeline of each shipment with public-safe fields only, hiding internal notes', () => {
    const order = Order.create(
      { id: 'abcdef12-0000-4000-8000-000000000000', tenantId: 't', storeId: 's', customerId: 'c', items: [{ productId: null, description: 'Lote', quantity: 5, unitPriceCents: 1_000 }] },
      (() => { let n = 0; return () => `item-${++n}`; })(),
      new Date('2026-01-01T00:00:00Z'),
    );
    order.markPaid(new Date());
    order.addShipment({ id: 'sh1', allocations: [{ orderItemId: 'item-1', quantity: 5 }], carrier: 'Transportadora do Zé', trackingCode: 'X1234' }, new Date());
    const at = (day: number) => new Date(`2026-01-0${day}T10:00:00Z`);
    const shown = { shipmentId: 'sh1', occurredAt: at(2), status: 'in_transit' as const, description: 'Em trânsito', location: 'Curitiba', visibleToBuyer: true };
    const view = toPublicOrder(order.toSnapshot(), { name: 'Loja', slug: 'loja' }, null, [
      shown,
      { ...shown, occurredAt: at(3), description: 'Nota interna', visibleToBuyer: false },
      { ...shown, shipmentId: 'other', description: 'Outro envio' },
    ]);
    assert.deepEqual(view.shipments[0]!.events, [{ occurredAt: at(2), status: 'in_transit', description: 'Em trânsito', location: 'Curitiba' }]);
    assert.equal(view.shipments[0]!.trackingUrl, null, 'free-text carriers have no link');
    assert.ok(!JSON.stringify(view).includes('visibleToBuyer'));
  });

  it('exposes only the refund status and amounts to the buyer', () => {
    const order = Order.create(
      { id: 'abcdef12-0000-4000-8000-000000000000', tenantId: 't', storeId: 's', customerId: 'c', items: [{ productId: null, description: 'Lote', quantity: 5, unitPriceCents: 1_000 }] },
      () => 'item-1',
      new Date('2026-01-01T00:00:00Z'),
    );
    order.markPaid(new Date());
    const view = (refundedCents: number, pending = 0) => toPublicOrder({ ...order.toSnapshot(), refundedCents }, { name: 'Loja', slug: 'loja' }, null, [], pending).refund;
    assert.equal(view(0), null);
    assert.deepEqual(view(0, 1_000), { status: 'pending', refundedCents: 0, pendingCents: 1_000 });
    assert.deepEqual(view(2_000), { status: 'partial', refundedCents: 2_000, pendingCents: 0 });
    assert.deepEqual(view(5_000), { status: 'full', refundedCents: 5_000, pendingCents: 0 });
  });
});
