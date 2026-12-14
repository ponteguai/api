import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BusinessRuleError, ValidationError } from '../../../shared/domain/errors';
import type { OrderOrigin } from '../../orders/application/ports';
import type { Order } from '../../orders/domain/order';
import type { OrderRequest } from '../domain/conversation';
import { ApproveOrderRequest } from './management-use-cases';
import type { QuoteNotice, QuoteNotifier } from './quote-notifier';

const TENANT = '11111111-1111-4111-8111-111111111111';
const STORE = '22222222-2222-4222-8222-222222222222';
const CONVERSATION = '55555555-5555-4555-8555-555555555555';
const REQUEST = '66666666-6666-4666-8666-666666666666';
const NOW = new Date('2030-03-04T15:00:00Z');
const runner = {
  run: <T>(_t: string, work: () => Promise<T>) => work(),
  runAsUser: <T>(_u: string, work: () => Promise<T>) => work(),
  runAsSystem: <T>(work: () => Promise<T>) => work(),
};

function setup(notice: QuoteNotice | 'throws' = 'sent') {
  const request: OrderRequest = {
    id: REQUEST,
    tenantId: TENANT,
    storeId: STORE,
    conversationId: CONVERSATION,
    contactPhone: '5545999990001',
    contactName: 'Maria',
    items: [{ description: 'Capinha', quantity: 3 }],
    notes: null,
    status: 'pending',
    orderId: null,
    resolvedAt: null,
    createdAt: NOW,
  };
  const inserted: { order: Order; origin?: OrderOrigin }[] = [];
  const quoted: string[] = [];
  let n = 0;
  const quotes: QuoteNotifier = {
    quoteReady: async (input) => {
      quoted.push(input.order.id);
      if (notice === 'throws') throw new Error('boom');
      return notice;
    },
  };
  const approve = (withNotifier = true) =>
    new ApproveOrderRequest(
      runner,
      {
        findById: async () => request,
        resolve: async (_id: string, status: OrderRequest['status']) => {
          request.status = status;
        },
      } as never,
      { findByContact: async () => null, insert: async () => undefined } as never,
      { insert: async (order: Order, origin?: OrderOrigin) => void inserted.push({ order, origin }) } as never,
      { newId: () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`, now: () => NOW },
      undefined,
      withNotifier ? quotes : null,
    );
  return { approve, inserted, quoted, request };
}

describe('approving a custom order request', () => {
  it('creates the order tied to its conversation as a quote, then sends the quote to the customer', async () => {
    const { approve, inserted, quoted } = setup('sent');
    const result = await approve().execute(TENANT, REQUEST, { unitPricesCents: [4_990] });
    assert.equal(result.customerNotification, 'sent');
    assert.equal(result.totalCents, 3 * 4_990);
    assert.deepEqual(inserted[0]!.origin, { source: 'quote', conversationId: CONVERSATION });
    assert.deepEqual(quoted, [result.id]);
  });

  it('does not send anything when asked not to, and reports why nothing went out when there is no notifier', async () => {
    const quiet = setup();
    assert.equal((await quiet.approve().execute(TENANT, REQUEST, { unitPricesCents: [100], notifyCustomer: false })).customerNotification, 'skipped');
    assert.equal(quiet.quoted.length, 0);
    const bare = setup();
    assert.equal((await bare.approve(false).execute(TENANT, REQUEST, { unitPricesCents: [100] })).customerNotification, 'skipped');
  });

  it('passes on what the notifier reports, and validates before changing anything', async () => {
    assert.equal((await setup('no_channel').approve().execute(TENANT, REQUEST, { unitPricesCents: [100] })).customerNotification, 'no_channel');
    const bad = setup();
    await assert.rejects(bad.approve().execute(TENANT, REQUEST, { unitPricesCents: [100], notifyCustomer: 'yes' }), ValidationError);
    await assert.rejects(bad.approve().execute(TENANT, REQUEST, { unitPricesCents: [100, 200] }), ValidationError);
    assert.equal(bad.inserted.length, 0);
    const once = setup();
    await once.approve().execute(TENANT, REQUEST, { unitPricesCents: [100] });
    await assert.rejects(once.approve().execute(TENANT, REQUEST, { unitPricesCents: [100] }), BusinessRuleError);
  });
});
