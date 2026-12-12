import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import type { EntitlementChecker } from '../../../shared/application/entitlements.port';
import type { StaffAlert } from '../../../shared/application/staff-alerts.port';
import { PlanLimitError } from '../../../shared/domain/errors';
import type { Agent, AgentTool } from '../domain/agent';
import type { ChatMessage, Conversation, ConversationStatus } from '../domain/conversation';
import type { CatalogEntry } from '../../storefront/domain/cart';
import { AgentToolbox, HANDOFF_REPLY, RunAgentTurn, type ProductPhotos } from './agent-runtime';
import { CreateAgent, CreateChannel } from './management-use-cases';
import type { LlmProvider, MessagingGateway } from './ports';

const TENANT = '11111111-1111-4111-8111-111111111111';
const STORE = '22222222-2222-4222-8222-222222222222';
const CHANNEL = '33333333-3333-4333-8333-333333333333';
const AGENT = '44444444-4444-4444-8444-444444444444';
const CONVERSATION = '55555555-5555-4555-8555-555555555555';
const NOW = new Date('2026-12-10T12:00:00Z');

const runner = {
  run: <T>(_tenantId: string, work: () => Promise<T>) => work(),
  runAsUser: <T>(_userId: string, work: () => Promise<T>) => work(),
  runAsSystem: <T>(work: () => Promise<T>) => work(),
};

class World {
  status: ConversationStatus = 'ai';
  sent: string[] = [];
  images: [string, string | null][] = [];
  failImage: string | null = null;
  photos: ProductPhotos[] = [];
  stored: ChatMessage[] = [];
  alerts: StaffAlert[] = [];
  llmCalls = 0;

  conversation = (): Conversation => ({ id: CONVERSATION, tenantId: TENANT, channelId: CHANNEL, contactPhone: '5511999990000', contactName: 'Maria', status: this.status, lastMessageAt: NOW, createdAt: NOW });

  llm: LlmProvider = {
    complete: async () => {
      this.llmCalls += 1;
      return { text: 'Olá! Como posso ajudar?', toolCalls: [] };
    },
  };
  gateway = {
    sendText: async (_instance: string, _phone: string, text: string) => {
      this.sent.push(text);
      return { providerMessageId: null };
    },
    sendImage: async (_instance: string, _phone: string, url: string, caption: string | null) => {
      if (url === this.failImage) throw new Error('media download failed');
      this.images.push([url, caption]);
      return { providerMessageId: null };
    },
  } as unknown as MessagingGateway;

  turn(entitlements?: Pick<EntitlementChecker, 'aiRepliesAvailable'>) {
    return new RunAgentTurn({
      runner,
      agents: { findById: async () => ({ id: AGENT, tenantId: TENANT, name: 'Sofia', systemPrompt: '', model: null, temperature: 0.3, enabledTools: [], active: true, createdAt: NOW, updatedAt: NOW }) as Agent } as never,
      channels: { findById: async () => ({ id: CHANNEL, tenantId: TENANT, storeId: STORE, instanceName: 'ch-1', agentId: AGENT }) } as never,
      conversations: {
        findById: async () => this.conversation(),
        listMessages: async () => [{ id: 'm1', tenantId: TENANT, conversationId: CONVERSATION, direction: 'in', sender: 'contact', body: 'oi', providerMessageId: null, createdAt: NOW }],
        countAgentMessagesSince: async () => 0,
        insertMessage: async (message: ChatMessage) => {
          this.stored.push(message);
          return true;
        },
        touch: async () => undefined,
        setStatus: async (_id: string, status: ConversationStatus) => {
          this.status = status;
        },
      } as never,
      stores: { findById: async () => ({ id: STORE, name: 'Loja Foz', slug: 'loja-foz' }) } as never,
      llm: this.llm,
      gateway: this.gateway,
      toolbox: () => ({ handedOff: false, photos: this.photos, execute: async () => '{}' }) as unknown as AgentToolbox,
      alerts: { notify: async (_tenantId, alert) => void this.alerts.push(alert) },
      entitlements,
      clock: { newId: () => 'new-message-id', now: () => NOW },
      log: () => undefined,
    });
  }
}

describe('the agent and the plan\'s monthly AI replies', () => {
  let w: World;
  beforeEach(() => {
    w = new World();
  });

  it('answers while the plan still has replies left', async () => {
    await w.turn({ aiRepliesAvailable: async () => true }).execute(TENANT, CONVERSATION);
    assert.equal(w.llmCalls, 1);
    assert.deepEqual(w.sent, ['Olá! Como posso ajudar?']);
    assert.equal(w.status, 'ai');
    assert.equal(w.alerts.length, 0);
  });

  it('hands the conversation to a person, without calling the model, once the allowance is used up', async () => {
    await w.turn({ aiRepliesAvailable: async () => false }).execute(TENANT, CONVERSATION);

    assert.equal(w.llmCalls, 0, 'no paid model call');
    assert.deepEqual(w.sent, [HANDOFF_REPLY], 'the customer is told a person will continue');
    assert.equal(w.status, 'human', 'the agent stops answering this conversation');
    assert.equal(w.alerts.length, 1, 'the staff is warned');
    assert.match(w.alerts[0]!.lines.join(' '), /limite mensal de respostas automáticas do plano/);
    assert.equal(w.alerts[0]!.actionPath, '/conversations');
  });

  it('is not limited when no entitlement checker is configured', async () => {
    await w.turn(undefined).execute(TENANT, CONVERSATION);
    assert.equal(w.llmCalls, 1);
  });
});

describe('creating agents and channels against the plan', () => {
  const denied = (what: 'agent' | 'channel') =>
    ({
      assertCanAddAgent: async () => {
        if (what === 'agent') throw new PlanLimitError('the Free plan allows 1 AI agent: upgrade to add more');
      },
      assertCanAddChannel: async () => {
        if (what === 'channel') throw new PlanLimitError('the Free plan allows 1 WhatsApp number: upgrade to connect more');
      },
    }) as unknown as EntitlementChecker;

  it('does not insert an agent over the limit', async () => {
    const inserted: Agent[] = [];
    const create = new CreateAgent(runner, { insert: async (agent: Agent) => void inserted.push(agent) } as never, undefined, undefined, denied('agent'));
    await assert.rejects(create.execute(TENANT, { name: 'Bia' }), PlanLimitError);
    assert.equal(inserted.length, 0);

    const allowed = new CreateAgent(runner, { insert: async (agent: Agent) => void inserted.push(agent) } as never, undefined, undefined, denied('channel'));
    await allowed.execute(TENANT, { name: 'Bia' });
    assert.equal(inserted.length, 1);
  });

  it('neither stores a channel nor creates the WhatsApp instance over the limit', async () => {
    const calls: string[] = [];
    const channels = { insert: async () => void calls.push('insert') } as never;
    const gateway = { createInstance: async () => (calls.push('createInstance'), { qrBase64: null, pairingCode: null }) } as unknown as MessagingGateway;
    const create = new CreateChannel(runner, channels, gateway, 'https://api.example.com', undefined, undefined, denied('channel'));

    await assert.rejects(create.execute(TENANT, { storeId: STORE, name: 'Vendas', integration: 'baileys' }), PlanLimitError);
    assert.deepEqual(calls, [], 'nothing was written and Evolution was not called');
  });

  it('seals the instance token a gatekeeper returns and keeps it out of the view', async () => {
    const stored: Array<{ instanceName: string; instanceTokenCiphertext: string | null }> = [];
    const channels = {
      insert: async (channel: { instanceName: string; instanceTokenCiphertext: string | null }) => void stored.push({ ...channel }),
      update: async (channel: { instanceName: string; instanceTokenCiphertext: string | null }) => void (stored[0] = { ...channel }),
    } as never;
    const gateway = { createInstance: async () => ({ qrBase64: 'qr', pairingCode: null, instanceToken: 'plain-token' }) } as unknown as MessagingGateway;
    const tokens = { seal: async (_t: string, _c: string, token: string | null) => `sealed(${token})`, open: async () => null };
    const create = new CreateChannel(runner, channels, gateway, 'https://api.example.com', undefined, undefined, null, tokens, 'ponteguai-');

    const { channel } = await create.execute(TENANT, { storeId: STORE, name: 'Vendas', integration: 'baileys' });

    assert.match(stored[0]!.instanceName, /^ponteguai-[a-f0-9]{24}$/);
    assert.equal(stored[0]!.instanceTokenCiphertext, 'sealed(plain-token)');
    assert.ok(!('instanceTokenCiphertext' in channel) && !JSON.stringify(channel).includes('plain-token'));
  });

  it('deletes the new instance when storing its token fails', async () => {
    const deleted: string[] = [];
    const channels = { insert: async () => undefined, update: async () => undefined } as never;
    const gateway = {
      createInstance: async () => ({ qrBase64: null, pairingCode: null, instanceToken: 't' }),
      deleteInstance: async (name: string) => void deleted.push(name),
    } as unknown as MessagingGateway;
    const tokens = { seal: async () => Promise.reject(new Error('vault down')), open: async () => null };
    const create = new CreateChannel(runner, channels, gateway, 'https://api.example.com', undefined, undefined, null, tokens, 'ponteguai-');

    await assert.rejects(create.execute(TENANT, { storeId: STORE, name: 'Vendas', integration: 'baileys' }), /vault down/);
    assert.equal(deleted.length, 1);
    assert.match(deleted[0]!, /^ponteguai-/);
  });
});

describe('the agent turn output and giving up', () => {
  let w: World;
  beforeEach(() => {
    w = new World();
  });

  it('sends Markdown from the model as WhatsApp text', async () => {
    w.llm = { complete: async () => ({ text: 'Temos:\n*   **perfume 1**: R$ 10,00', toolCalls: [] }) };
    await w.turn().execute(TENANT, CONVERSATION);
    assert.deepEqual(w.sent, ['Temos:\n- *perfume 1*: R$ 10,00']);
  });

  it('tells the customer a person will answer and hands over when the job died with the last message unanswered', async () => {
    await w.turn().giveUp(TENANT, CONVERSATION);
    assert.deepEqual(w.sent, [HANDOFF_REPLY]);
    assert.equal(w.status, 'human');
  });

  it('does nothing when a person already took the conversation over', async () => {
    w.status = 'human';
    await w.turn().giveUp(TENANT, CONVERSATION);
    assert.deepEqual(w.sent, []);
  });
});

describe('agent tools with products the model names instead of ids', () => {
  const P1 = '66666666-6666-4666-8666-666666666661';
  const P10 = '66666666-6666-4666-8666-666666666610';
  const entry = (productId: string, name: string, priceCents: number): CatalogEntry => ({ productId, sku: name, name, description: null, brand: 'Dior', tags: [], imageUrls: [`https://cdn.example.com/${name}.jpg`], priceCents });
  const catalog = [entry(P1, 'Perfume 1', 1_000), entry(P10, 'Perfume 10', 1_500)];
  const checkouts: unknown[] = [];

  const toolbox = () =>
    new AgentToolbox(
      {
        runner,
        catalog: {
          listPublished: async (_store: string, page: { search?: string }) => catalog.filter((product) => !page.search || product.name.toLowerCase().includes(page.search.toLowerCase())),
          findPublished: async (_store: string, ids: string[]) => catalog.filter((product) => ids.includes(product.productId)),
        } as never,
        checkout: {
          execute: async (_slug: string, input: { items: unknown }) => {
            checkouts.push(input.items);
            return { reference: 'ABCD1234', totalCents: 2_000, items: [{ description: 'Perfume 1', quantity: 2, unitPriceCents: 1_000 }], checkoutUrl: null } as never;
          },
        },
        customers: {} as never,
        orders: {} as never,
        orderRequests: {} as never,
        conversations: {} as never,
        log: () => undefined,
      },
      { tenantId: TENANT, storeId: STORE, storeSlug: 'loja-foz', conversationId: CONVERSATION, contactPhone: '5511999990000', contactName: 'Maria' },
      ['search_catalog', 'quote_cart', 'create_order'],
    );
  const call = async (name: string, args: unknown) => JSON.parse(await toolbox().execute({ id: 'c1', name, arguments: JSON.stringify(args) }));

  it('searches with brand and the number of photos (no links for the model to paste)', async () => {
    const result = await call('search_catalog', { query: 'perfume 1' });
    assert.deepEqual(result.products[0], { productId: P1, name: 'Perfume 1', brand: 'Dior', price: result.products[0].price, description: null, photos: 1 });
    assert.match(result.products[0].price, /^R\$\s10,00$/);
  });

  it('quotes and orders by exact product name when the id was lost between messages', async () => {
    const quote = await call('quote_cart', { items: [{ productId: 'perfume  1', quantity: 2 }] });
    assert.match(quote.total, /^R\$\s20,00$/);
    assert.equal(quote.lines[0].productId, P1);

    checkouts.length = 0;
    const order = await call('create_order', { items: [{ productId: 'Perfume 1', quantity: 2 }] });
    assert.equal(order.orderReference, 'ABCD1234');
    assert.deepEqual(checkouts, [[{ productId: P1, quantity: 2 }]], 'the checkout receives the real id');
  });

  it('returns the candidates instead of failing when a name is ambiguous or unknown', async () => {
    const ambiguous = await call('quote_cart', { items: [{ productId: 'perfume', quantity: 1 }] });
    assert.match(ambiguous.error, /not available in this store or were not identified/);
    assert.deepEqual(ambiguous.unresolved[0].candidates.map((candidate: { productId: string }) => candidate.productId), [P1, P10]);

    const unknown = await call('create_order', { items: [{ productId: 'iPhone', quantity: 10 }] });
    assert.deepEqual(unknown.unresolved, [{ reference: 'iPhone', candidates: [] }]);
  });
});

describe('product photos on WhatsApp', () => {
  let w: World;
  beforeEach(() => {
    w = new World();
  });

  it('sends the reply, then every photo grouped by product with name and price on the first one', async () => {
    w.photos = [
      { productId: 'p1', caption: 'Sauvage · R$ 599,00', imageUrls: ['https://cdn.example.com/s1.jpg', 'https://cdn.example.com/s2.jpg'] },
      { productId: 'p2', caption: 'Bleu · R$ 699,00', imageUrls: ['https://cdn.example.com/b1.webp'] },
    ];
    await w.turn().execute(TENANT, CONVERSATION);
    assert.deepEqual(w.sent, ['Olá! Como posso ajudar?']);
    assert.deepEqual(w.images, [
      ['https://cdn.example.com/s1.jpg', 'Sauvage · R$ 599,00'],
      ['https://cdn.example.com/s2.jpg', null],
      ['https://cdn.example.com/b1.webp', 'Bleu · R$ 699,00'],
    ]);
    assert.deepEqual(w.stored.slice(1).map((message) => message.body), ['📷 Sauvage · R$ 599,00 (1/2)', '📷 Sauvage · R$ 599,00 (2/2)', '📷 Bleu · R$ 699,00']);
  });

  it('sends the link of a photo the gateway could not deliver', async () => {
    w.photos = [{ productId: 'p1', caption: 'Sauvage · R$ 599,00', imageUrls: ['https://cdn.example.com/s1.jpg', 'https://cdn.example.com/broken.jpg'] }];
    w.failImage = 'https://cdn.example.com/broken.jpg';
    await w.turn().execute(TENANT, CONVERSATION);
    assert.deepEqual(w.images, [['https://cdn.example.com/s1.jpg', 'Sauvage · R$ 599,00']]);
    assert.deepEqual(w.sent, ['Olá! Como posso ajudar?', 'Fotos:\nSauvage · R$ 599,00: https://cdn.example.com/broken.jpg']);
  });

  it('sends nothing once a person took the conversation over', async () => {
    w.photos = [{ productId: 'p1', caption: 'Sauvage', imageUrls: ['https://cdn.example.com/s1.jpg'] }];
    w.status = 'human';
    await w.turn().execute(TENANT, CONVERSATION);
    assert.deepEqual([w.sent, w.images], [[], []]);
  });
});

describe('send_product_photos tool', () => {
  const id = (n: number) => `77777777-7777-4777-8777-${String(n).padStart(12, '0')}`;
  const images = (count: number, name: string) => Array.from({ length: count }, (_, i) => `https://cdn.example.com/${name}-${i + 1}.jpg`);
  const product = (n: number, name: string, photos: number): CatalogEntry => ({ productId: id(n), sku: name, name, description: null, brand: null, tags: [], imageUrls: images(photos, name), priceCents: 10_000 * n });
  const catalog = [product(1, 'Sauvage', 3), product(2, 'Bleu', 0), ...Array.from({ length: 5 }, (_, i) => product(3 + i, `Big ${i}`, 8))];

  const make = (enabled: AgentTool[]) =>
    new AgentToolbox(
      {
        runner,
        catalog: {
          listPublished: async (_store: string, page: { search?: string }) => catalog.filter((entry) => !page.search || entry.name.toLowerCase().includes(page.search.toLowerCase())),
          findPublished: async (_store: string, ids: string[]) => catalog.filter((entry) => ids.includes(entry.productId)),
        } as never,
        checkout: {} as never,
        customers: {} as never,
        orders: {} as never,
        orderRequests: {} as never,
        conversations: {} as never,
        log: () => undefined,
      },
      { tenantId: TENANT, storeId: STORE, storeSlug: 'loja-foz', conversationId: CONVERSATION, contactPhone: '5511999990000', contactName: 'Maria' },
      enabled,
    );

  it('comes with search_catalog and queues every photo of each product, grouped, by id or exact name', async () => {
    const box = make(['search_catalog']);
    const result = JSON.parse(await box.execute({ id: 'c1', name: 'send_product_photos', arguments: JSON.stringify({ products: [id(1), 'bleu'] }) }));
    assert.deepEqual(result.queued, [{ name: 'Sauvage', photos: 3 }]);
    assert.deepEqual(result.noPhoto, ['Bleu']);
    assert.deepEqual(box.photos.map((group) => [group.caption.startsWith('Sauvage · R$'), group.imageUrls]), [[true, images(3, 'Sauvage')]]);
  });

  it('stops at the per-reply photo limit and says which products were left out', async () => {
    const box = make(['search_catalog']);
    const result = JSON.parse(await box.execute({ id: 'c1', name: 'send_product_photos', arguments: JSON.stringify({ products: [id(3), id(4), id(5)] }) }));
    assert.deepEqual(result.queued.map((entry: { name: string }) => entry.name), ['Big 0', 'Big 1']);
    assert.deepEqual(result.skipped, ['Big 2']);
    assert.equal(box.photos.reduce((sum, group) => sum + group.imageUrls.length, 0), 16);
  });

  it('is not available to an agent without search_catalog', async () => {
    const box = make(['quote_cart']);
    const result = JSON.parse(await box.execute({ id: 'c1', name: 'send_product_photos', arguments: JSON.stringify({ products: [id(1)] }) }));
    assert.match(result.error, /not available/);
    assert.equal(box.photos.length, 0);
  });
});