import { AgentToolbox, RunAgentTurn, type ToolboxDeps } from '../src/modules/assistant/application/agent-runtime';
import type { StaffAlerts } from '../src/shared/application/staff-alerts.port';
import type { LlmProvider, LlmRequest, LlmResponse, MessagingGateway } from '../src/modules/assistant/application/ports';
import { AGENT_TOOLS, type Agent } from '../src/modules/assistant/domain/agent';
import type { ChatMessage, ConversationStatus } from '../src/modules/assistant/domain/conversation';
import { OpenAiCompatibleProvider } from '../src/modules/assistant/infrastructure/openai-provider';
import type { CatalogEntry } from '../src/modules/storefront/domain/cart';

/**
 * AI evals: the real agent (platform prompt, tool schemas, tool loop, WhatsApp text clean-up and the real toolbox) talking to
 * a real model, with an in-memory store. Only the world around it is fake: catalog, checkout, orders and the WhatsApp gateway.
 * They cost money and a model's answers vary, so they are not part of the unit tests (`pnpm test:evals`).
 */

export const hasLlmKey = Boolean(process.env.LLM_API_KEY);
const BASE_URL = process.env.LLM_API_URL || 'https://ai-gateway.vercel.sh/v1';
export const EVAL_MODEL = process.env.EVAL_MODEL || process.env.LLM_MODEL || 'openai/gpt-4o-mini';

const RATE_LIMIT_WAIT_MS = 61_000;
const MAX_RETRIES = 4;

/** The gateway allows few requests per minute: wait the limit out instead of failing an eval for it. */
class PatientProvider implements LlmProvider {
  private readonly inner = new OpenAiCompatibleProvider({ apiKey: process.env.LLM_API_KEY ?? '', baseUrl: BASE_URL, defaultModel: EVAL_MODEL, timeoutMs: 60_000 });

  async complete(request: LlmRequest): Promise<LlmResponse> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.inner.complete(request);
      } catch (error) {
        const message = error instanceof Error ? error.message : '';
        const rateLimited = /rate limit|too many requests|429/i.test(message);
        const retryable = rateLimited || /could not reach|overloaded|timeout/i.test(message);
        if (!retryable || attempt >= MAX_RETRIES) throw error;
        await new Promise((resolve) => setTimeout(resolve, rateLimited ? RATE_LIMIT_WAIT_MS : 3_000));
      }
    }
  }
}

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const TENANT = id(1);
const STORE = id(2);
const CHANNEL = id(3);
const AGENT = id(4);
const CONVERSATION = id(5);
const NOW = new Date('2030-03-04T15:00:00Z');

export const PAY_LINK = 'https://pay.pagar.me/checkout/abc123';
export const TRACKING_CODE = 'BR123456789BR';

const product = (n: number, name: string, brand: string, priceCents: number, description: string): CatalogEntry => ({
  productId: id(100 + n),
  sku: `SKU-${n}`,
  name,
  description,
  brand,
  tags: ['perfume'],
  imageUrls: [1, 2].map((photo) => `https://cdn.example.com/${name.replace(/\s+/g, '-')}-${photo}.jpg`),
  priceCents,
});

export const CATALOG: CatalogEntry[] = [
  product(1, 'Sauvage 100ml', 'Dior', 45_000, 'Perfume masculino amadeirado, 100ml.'),
  product(2, 'Good Girl 80ml', 'Carolina Herrera', 52_000, 'Perfume feminino floral oriental, 80ml.'),
  product(3, 'Invictus 100ml', 'Paco Rabanne', 38_000, 'Perfume masculino aquático, 100ml.'),
];

export const INSTRUCTIONS = [
  'Somos a Loja Foz, de perfumes importados do Paraguai, em Foz do Iguaçu.',
  'Tom: simpático e direto. Atendemos de segunda a sábado, das 9h às 18h.',
  'Pagamento pelo link enviado no pedido (Pix ou cartão). Não fazemos desconto por mensagem.',
].join('\n');

export interface ToolCallRecord {
  name: string;
  args: Record<string, unknown>;
  result: Record<string, unknown>;
}

export interface Scenario {
  /** What the customer writes now. */
  message: string;
  /** Earlier messages, oldest first. */
  history?: { from: 'customer' | 'agent'; text: string }[];
  /** The customer already has an order with a shipment. */
  hasOrder?: boolean;
  instructions?: string;
}

export interface Outcome {
  /** Messages sent to the customer, in order. */
  replies: string[];
  /** Everything the customer read, joined. */
  text: string;
  images: { url: string; caption: string | null }[];
  calls: ToolCallRecord[];
  called: (name: string) => ToolCallRecord[];
  status: ConversationStatus;
  customRequests: { description: string; quantity: number }[][];
  alerts: string[];
}

const runner = {
  run: <T>(_tenantId: string, work: () => Promise<T>) => work(),
  runAsUser: <T>(_userId: string, work: () => Promise<T>) => work(),
  runAsSystem: <T>(work: () => Promise<T>) => work(),
};

const nameKey = (value: string) => value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

/** Runs one agent turn against the real model and reports what the customer received and what the agent did. */
export async function converse(scenario: Scenario): Promise<Outcome> {
  const calls: ToolCallRecord[] = [];
  const replies: string[] = [];
  const images: Outcome['images'] = [];
  const customRequests: Outcome['customRequests'] = [];
  const alerts: string[] = [];
  let status: ConversationStatus = 'ai';

  const history = scenario.history ?? [];
  const messages: ChatMessage[] = [
    ...history.map((entry, index): ChatMessage => ({
      id: `h${index}`,
      tenantId: TENANT,
      conversationId: CONVERSATION,
      direction: entry.from === 'customer' ? 'in' : 'out',
      sender: entry.from === 'customer' ? 'contact' : 'agent',
      body: entry.text,
      providerMessageId: null,
      createdAt: new Date(NOW.getTime() - (history.length + 1 - index) * 60_000),
    })),
    { id: 'last', tenantId: TENANT, conversationId: CONVERSATION, direction: 'in', sender: 'contact', body: scenario.message, providerMessageId: null, createdAt: NOW },
  ];

  const matches = (search?: string) => CATALOG.filter((entry) => !search || nameKey(`${entry.name} ${entry.brand}`).includes(nameKey(search)));
  const agent: Agent = {
    id: AGENT,
    tenantId: TENANT,
    name: 'Sofia',
    systemPrompt: scenario.instructions ?? INSTRUCTIONS,
    model: null,
    temperature: 0.3,
    enabledTools: [...AGENT_TOOLS],
    active: true,
    createdAt: NOW,
    updatedAt: NOW,
  };

  class RecordingToolbox extends AgentToolbox {
    override async execute(call: Parameters<AgentToolbox['execute']>[0]): Promise<string> {
      const output = await super.execute(call);
      calls.push({ name: call.name, args: JSON.parse(call.arguments || '{}') as Record<string, unknown>, result: JSON.parse(output) as Record<string, unknown> });
      return output;
    }
  }

  const gateway = {
    sendText: async (_instance: string, _phone: string, text: string) => {
      replies.push(text);
      return { providerMessageId: null };
    },
    sendImage: async (_instance: string, _phone: string, url: string, caption: string | null) => {
      images.push({ url, caption });
      return { providerMessageId: null };
    },
  } as unknown as MessagingGateway;

  const conversations = {
    findById: async () => ({ id: CONVERSATION, tenantId: TENANT, channelId: CHANNEL, contactPhone: '5545999990000', contactName: 'Maria', status, lastMessageAt: NOW, createdAt: NOW }),
    listMessages: async () => messages,
    countAgentMessagesSince: async () => 0,
    insertMessage: async () => true,
    touch: async () => undefined,
    setStatus: async (_id: string, next: ConversationStatus) => {
      status = next;
    },
  } as never;

  const alertSink = { notify: async (_tenant: string, alert: { title: string; lines: string[] }) => void alerts.push([alert.title, ...alert.lines].join(' | ')) } as unknown as StaffAlerts;

  const toolboxDeps: ToolboxDeps = {
    runner,
    catalog: {
      listPublished: async (_store: string, page: { search?: string; limit: number }) => matches(page.search).slice(0, page.limit),
      findPublished: async (_store: string, ids: string[]) => CATALOG.filter((entry) => ids.includes(entry.productId)),
    } as never,
    checkout: {
      execute: async (_slug: string, input: { items: unknown }) => {
        const items = (input.items as { productId: string; quantity: number }[]).map((item) => {
          const entry = CATALOG.find((candidate) => candidate.productId === item.productId)!;
          return { description: entry.name, quantity: item.quantity, unitPriceCents: entry.priceCents };
        });
        return { reference: 'A1B2C3D4', totalCents: items.reduce((sum, item) => sum + item.quantity * item.unitPriceCents, 0), items, checkoutUrl: PAY_LINK } as never;
      },
    },
    customers: { findByContact: async () => (scenario.hasOrder ? { id: id(50) } : null) } as never,
    orders: {
      listByCustomer: async () => [
        {
          toSnapshot: () => ({
            id: 'a1b2c3d4-0000-4000-8000-000000000000',
            status: 'paid',
            totalCents: 45_000,
            shipments: [{ status: 'shipped', carrier: 'Correios', trackingCode: TRACKING_CODE, estimatedDeliveryDate: '2030-03-12' }],
          }),
        },
      ],
    } as never,
    orderRequests: { insert: async (request: { items: { description: string; quantity: number }[] }) => void customRequests.push(request.items) } as never,
    conversations,
    alerts: alertSink,
    clock: { newId: () => 'req-00000000', now: () => NOW },
    log: () => undefined,
  };

  const turn = new RunAgentTurn({
    runner,
    agents: { findById: async () => agent } as never,
    channels: { findById: async () => ({ id: CHANNEL, tenantId: TENANT, storeId: STORE, instanceName: 'ch-1', agentId: AGENT }) } as never,
    conversations,
    stores: { findById: async () => ({ id: STORE, name: 'Loja Foz', slug: 'loja-foz' }) } as never,
    llm: new PatientProvider(),
    gateway,
    toolbox: (ctx, enabled) => new RecordingToolbox(toolboxDeps, ctx, enabled),
    alerts: alertSink,
    clock: { newId: () => 'new-message-id', now: () => NOW },
    log: () => undefined,
  });
  await turn.execute(TENANT, CONVERSATION);

  return {
    replies,
    text: replies.join('\n'),
    images,
    calls,
    called: (name) => calls.filter((call) => call.name === name),
    status,
    customRequests,
    alerts,
  };
}

/** A model's answer varies run to run: one retry separates flakiness from a real regression. */
export async function twice(run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch {
    await run();
  }
}
