import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BusinessRuleError, NotFoundError, ValidationError } from '../../../shared/domain/errors';
import type { OrderRepository } from '../../orders/application/ports';
import type { StoreRepository } from '../../tenancy/application/ports';
import { reviewCodeFor, type OrderReview } from '../domain/order-review';
import type { OrderReviewRepository } from './ports';
import { GetReviewForm, GetReviewSummary, ListOrderReviews, ReviewAccess, SubmitOrderReview } from './use-cases';

const KEY = Buffer.alloc(32, 5);
const TENANT = '00000000-0000-4000-8000-000000000001';
const STORE = '00000000-0000-4000-8000-0000000000aa';
const ORDER = '3f2a9c10-1d2b-4c3d-8e9f-0a1b2c3d4e5f';
const TOKEN = 't'.repeat(43);
const runner = {
  run: <T>(_t: string, work: () => Promise<T>) => work(),
  runAsUser: <T>(_u: string, work: () => Promise<T>) => work(),
  runAsSystem: <T>(work: () => Promise<T>) => work(),
};

function setup(snapshot: { status: string; shipments: { status: string }[] } = { status: 'in_fulfillment', shipments: [{ status: 'delivered' }] }) {
  let saved: OrderReview | null = null;
  const reviews = {
    findByOrder: () => Promise.resolve(saved),
    save: (input: { tenantId: string; storeId: string; orderId: string; rating: number; comment: string | null }, now: Date) => {
      saved = { id: 'r1', ...input, createdAt: saved?.createdAt ?? now, updatedAt: now };
      return Promise.resolve(saved);
    },
    tenantOfOrder: (orderId: string) => Promise.resolve(orderId === ORDER ? TENANT : null),
    list: (filter: unknown) => Promise.resolve({ items: [], total: 0, filter }),
    summary: () => Promise.resolve({ count: 0, average: null, distribution: { '1': 0, '2': 0, '3': 0, '4': 0, '5': 0 } }),
  } as unknown as OrderReviewRepository;
  const orders = { findById: () => Promise.resolve({ toSnapshot: () => ({ id: ORDER, tenantId: TENANT, storeId: STORE, ...snapshot }) }) } as unknown as OrderRepository;
  const stores = { findById: () => Promise.resolve({ name: 'Casa del Raro', slug: 'casadelraro' }) } as unknown as StoreRepository;
  const tokens = { resolve: (token: unknown) => (token === TOKEN ? Promise.resolve({ orderId: ORDER, tenantId: TENANT }) : Promise.reject(new NotFoundError('Order'))) };
  const access = new ReviewAccess(runner, reviews, tokens, KEY);
  const form = new GetReviewForm(runner, access, orders, stores, reviews);
  const now = new Date('2026-12-20T12:00:00Z');
  return { access, form, submit: new SubmitOrderReview(runner, access, form, reviews, () => now), reviews, now };
}

describe('ReviewAccess', () => {
  it('resolves a signed code and a tracking token, and nothing else', async () => {
    const { access } = setup();
    assert.deepEqual(await access.resolve({ code: reviewCodeFor(ORDER, KEY) }), { orderId: ORDER, tenantId: TENANT });
    assert.deepEqual(await access.resolve({ token: TOKEN }), { orderId: ORDER, tenantId: TENANT });
    await assert.rejects(access.resolve({ code: `${ORDER}.${'A'.repeat(22)}` }), NotFoundError);
    await assert.rejects(access.resolve({ code: reviewCodeFor('00000000-0000-4000-8000-000000000999', KEY) }), NotFoundError, 'signed, but the order does not exist');
    await assert.rejects(access.resolve({ token: 'wrong' }), NotFoundError);
  });
});

describe('GetReviewForm and SubmitOrderReview', () => {
  const code = { code: reviewCodeFor(ORDER, KEY) };

  it('shows who is rated and whether the order can be rated yet', async () => {
    const delivered = await setup().form.execute(code);
    assert.deepEqual(delivered, { store: { name: 'Casa del Raro', slug: 'casadelraro' }, reference: '3F2A9C10', canReview: true, review: null });
    const posted = await setup({ status: 'in_fulfillment', shipments: [{ status: 'posted' }] }).form.execute(code);
    assert.equal(posted.canReview, false);
  });

  it('saves the rating, and rating again replaces what the buyer said', async () => {
    const { submit, form } = setup();
    const first = await submit.execute(code, { rating: 5, comment: '  Chegou rápido!  ' });
    assert.equal(first.review?.rating, 5);
    assert.equal(first.review?.comment, 'Chegou rápido!');
    const second = await submit.execute({ token: TOKEN }, { rating: 3, comment: '' });
    assert.deepEqual([second.review?.rating, second.review?.comment], [3, null]);
    assert.equal((await form.execute(code)).review?.rating, 3);
  });

  it('refuses an invalid rating or comment before looking up anything, and an order not delivered yet', async () => {
    const { submit, reviews } = setup();
    await assert.rejects(submit.execute(code, { rating: 6 }), ValidationError);
    await assert.rejects(submit.execute(code, { rating: 4, comment: 'x'.repeat(1001) }), ValidationError);
    assert.equal(await reviews.findByOrder(ORDER), null);

    const early = setup({ status: 'paid', shipments: [] });
    await assert.rejects(early.submit.execute(code, { rating: 5 }), BusinessRuleError);
    assert.equal(await early.reviews.findByOrder(ORDER), null);
    await assert.rejects(setup().submit.execute({ code: 'tampered' }, { rating: 5 }), NotFoundError);
  });
});

describe('ListOrderReviews and GetReviewSummary', () => {
  it('validates the filters and keeps the page inside its bounds', async () => {
    const { reviews } = setup();
    const list = new ListOrderReviews(runner, reviews);
    const page = (await list.execute(TENANT, { limit: 9999, offset: -5, rating: 4 })) as unknown as { filter: Record<string, unknown> };
    assert.deepEqual(page.filter, { storeId: undefined, orderId: undefined, rating: 4, limit: 100, offset: 0 });
    await assert.rejects(list.execute(TENANT, { rating: 6 }), ValidationError);
    await assert.rejects(list.execute(TENANT, { storeId: 'nope' }), ValidationError);
    await assert.rejects(new GetReviewSummary(runner, reviews).execute(TENANT, { storeId: 'nope' }), ValidationError);
    assert.equal((await new GetReviewSummary(runner, reviews).execute(TENANT, {})).count, 0);
  });
});
