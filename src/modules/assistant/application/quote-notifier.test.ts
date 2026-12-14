import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BusinessRuleError, GatewayError } from '../../../shared/domain/errors';
import type { OrderSnapshot } from '../../orders/domain/order';
import type { ChatMessage, OrderRequest } from '../domain/conversation';
import { WhatsappQuoteNotifier } from './quote-notifier';

const TENANT = '11111111-1111-4111-8111-111111111111';
const STORE = '22222222-2222-4222-8222-222222222222';
const CONVERSATION = '55555555-5555-4555-8555-555555555555';
const NOW = new Date('2030-03-04T15:00:00Z');
const runner = {
  run: <T>(_t: string, work: () => Promise<T>) => work(),
  runAsUser: <T>(_u: string, work: () => Promise<T>) => work(),
  runAsSystem: <T>(work: () => Promise<T>) => work(),
};

const request = (over: Partial<OrderRequest> = {}): OrderRequest => ({
  id: '66666666-6666-4666-8666-666666666666',
  tenantId: TENANT,
  storeId: STORE,
  conversationId: CONVERSATION,
  contactPhone: '5545999990001',
  contactName: 'Maria Souza',
  items: [{ description: 'Bleu de Chanel 100ml', quantity: 20 }],
  notes: null,
  status: 'approved',
  orderId: null,
  resolvedAt: null,
  createdAt: NOW,
  ...over,
});
const order = {
  id: 'abcd1234-0000-4000-8000-000000000000',
  storeId: STORE,
  isTest: false,
  totalCents: 900_000,
  items: [{ description: 'Bleu de Chanel 100ml', quantity: 20, unitPriceCents: 45_000 }],
} as unknown as OrderSnapshot;

function setup(options: { link?: () => Promise<{ checkoutUrl: string | null }>; send?: 'sent' | 'no_channel' | 'failed'; conversationExists?: boolean } = {}) {
  const sent: { phone: string; text: string }[] = [];
  const stored: ChatMessage[] = [];
  const logs: string[] = [];
  const notifier = new WhatsappQuoteNotifier(
    runner,
    { findById: async () => ({ id: STORE, name: 'Loja Foz', externalFrontendUrl: null }) as never },
    { execute: options.link ?? (async () => ({ checkoutUrl: 'https://pay.example.com/abc' })) },
    {
      send: async (input) => {
        sent.push({ phone: input.phone, text: input.text });
        return options.send ?? 'sent';
      },
    },
    {
      findById: async () => (options.conversationExists === false ? null : ({ id: CONVERSATION } as never)),
      insertMessage: async (message: ChatMessage) => {
        stored.push(message);
        return true;
      },
      touch: async () => undefined,
    },
    (message) => void logs.push(message),
    { newId: () => 'm-1', now: () => NOW },
  );
  return { notifier, sent, stored, logs };
}

describe('the quote that goes to the customer after staff approve a custom request', () => {
  it('sends the items, the total and the payment link in the first person, and keeps it in the conversation', async () => {
    const { notifier, sent, stored } = setup();
    assert.equal(await notifier.quoteReady({ tenantId: TENANT, request: request(), order }), 'sent');
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.phone, '5545999990001');
    assert.match(sent[0]!.text, /Voltei com a cotação do seu pedido na Loja Foz/);
    assert.match(sent[0]!.text, /20 x Bleu de Chanel 100ml: R\$\s9\.000,00/);
    assert.match(sent[0]!.text, /Total: \*R\$\s9\.000,00\*/);
    assert.ok(sent[0]!.text.includes('https://pay.example.com/abc'));
    assert.doesNotMatch(sent[0]!.text, /equipe/i);
    assert.deepEqual([stored[0]?.direction, stored[0]?.sender, stored[0]?.conversationId], ['out', 'agent', CONVERSATION]);
    assert.equal(stored[0]?.body, sent[0]!.text);
  });

  it('still sends the quote, asking the customer to reply, when the store has no payment gateway or the provider is down', async () => {
    for (const failure of [new BusinessRuleError('configure the Pagar.me credentials of this store first'), new GatewayError('down')]) {
      const { notifier, sent, logs } = setup({ link: () => Promise.reject(failure) });
      assert.equal(await notifier.quoteReady({ tenantId: TENANT, request: request(), order }), 'sent');
      assert.match(sent[0]!.text, /me responda por aqui/);
      assert.ok(!sent[0]!.text.includes('http'));
      assert.equal(logs.length, failure instanceof GatewayError ? 1 : 0, 'only a provider outage is logged');
    }
  });

  it('reports what happened without keeping a message that was not delivered, and skips what has nobody to tell', async () => {
    const lost = setup({ send: 'no_channel' });
    assert.equal(await lost.notifier.quoteReady({ tenantId: TENANT, request: request(), order }), 'no_channel');
    assert.equal(lost.stored.length, 0);
    const broken = setup({ send: 'failed' });
    assert.equal(await broken.notifier.quoteReady({ tenantId: TENANT, request: request(), order }), 'failed');
    const nobody = setup();
    assert.equal(await nobody.notifier.quoteReady({ tenantId: TENANT, request: request({ contactPhone: 'removido' }), order }), 'skipped');
    assert.equal(nobody.sent.length, 0);
  });

  it('keeps working when the conversation is gone (the customer erased it)', async () => {
    const { notifier, sent, stored } = setup({ conversationExists: false });
    assert.equal(await notifier.quoteReady({ tenantId: TENANT, request: request(), order }), 'sent');
    assert.equal(sent.length, 1);
    assert.equal(stored.length, 0);
  });
});
