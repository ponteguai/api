import { after, describe, it } from 'node:test';
import path from 'node:path';
import { AgentToolbox, MEDIA_REPLY, RunAgentTurn, type ToolboxDeps } from '../src/modules/assistant/application/agent-runtime';
import { MEDIA_PLACEHOLDER } from '../src/modules/assistant/application/inbound-use-cases';
import type { StaffAlerts } from '../src/shared/application/staff-alerts.port';
import type { LlmProvider, LlmRequest, LlmResponse, MessagingGateway } from '../src/modules/assistant/application/ports';
import { AGENT_TOOLS, type Agent } from '../src/modules/assistant/domain/agent';
import type { ChatMessage, ConversationStatus } from '../src/modules/assistant/domain/conversation';
import { OpenAiCompatibleProvider } from '../src/modules/assistant/infrastructure/openai-provider';
import type { CatalogEntry } from '../src/modules/storefront/domain/cart';
import {
  CaseMeter,
  activeMeter,
  budgetsFromEnv,
  pricesFromEnv,
  readRun,
  renderTable,
  saveCase,
  writeLatest,
} from './measure';

export { MEDIA_PLACEHOLDER, MEDIA_REPLY };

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

/**
 * The gateway allows few requests per minute: wait the limit out instead of failing an eval for it. Times every call
 * (without the waiting) and counts its tokens for the case being measured.
 */
class PatientProvider implements LlmProvider {
  private readonly inner = new OpenAiCompatibleProvider({ apiKey: process.env.LLM_API_KEY ?? '', baseUrl: BASE_URL, defaultModel: EVAL_MODEL, timeoutMs: 60_000 });

  async complete(request: LlmRequest): Promise<LlmResponse> {
    for (let attempt = 0; ; attempt++) {
      const started = performance.now();
      try {
        const response = await this.inner.complete(request);
        activeMeter.getStore()?.record({ latencyMs: performance.now() - started, inputTokens: response.usage?.inputTokens, outputTokens: response.usage?.outputTokens });
        return response;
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

export const product = (n: number, name: string, brand: string, priceCents: number, description: string): CatalogEntry => ({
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
  catalog?: CatalogEntry[];
  /** How the customer shows up in the contact list. */
  contactName?: string | null;
}

/** A conversation: the customer's messages in order, each one answered by a real agent turn over everything said so far. */
export type ConversationSetup = Omit<Scenario, 'message'> & { turns: readonly string[] };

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

export interface PlacedOrder {
  reference: string;
  items: { description: string; quantity: number; unitPriceCents: number }[];
  totalCents: number;
  checkoutUrl: string;
}

/** What happened over a whole conversation. */
export interface ConversationOutcome {
  /** One outcome per customer message, in order. */
  turns: Outcome[];
  /** The outcome of the customer's `index`-th message (0-based). */
  turn: (index: number) => Outcome;
  /** The last turn: what the customer read at the end. */
  last: Outcome;
  /** Everything the agent said, in all turns. */
  text: string;
  calls: ToolCallRecord[];
  called: (name: string) => ToolCallRecord[];
  status: ConversationStatus;
  customRequests: Outcome['customRequests'];
  alerts: string[];
  /** Orders the checkout created, in the order of creation. */
  orders: PlacedOrder[];
  /** The conversation as stored: what the customer wrote and what the agent answered. */
  messages: { from: 'customer' | 'agent'; text: string }[];
}

const runner = {
  run: <T>(_tenantId: string, work: () => Promise<T>) => work(),
  runAsUser: <T>(_userId: string, work: () => Promise<T>) => work(),
  runAsSystem: <T>(work: () => Promise<T>) => work(),
};

const nameKey = (value: string) => value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

/**
 * The agent, its store and one customer, with everything kept between turns: the messages, the conversation's status and the
 * fake world (orders the checkout created, custom requests, staff alerts). `say` runs a real agent turn against the real model.
 */
export class Conversation {
  private readonly messages: ChatMessage[];
  private readonly catalog: CatalogEntry[];
  private readonly agent: Agent;
  private readonly orders: PlacedOrder[] = [];
  private readonly allCalls: ToolCallRecord[] = [];
  private readonly allCustomRequests: Outcome['customRequests'] = [];
  private readonly allAlerts: string[] = [];
  private readonly turns: Outcome[] = [];
  private status: ConversationStatus = 'ai';
  private clock = NOW.getTime() - 20 * 60_000;
  private sequence = 0;
  // The ones the current turn fills in
  private calls: ToolCallRecord[] = [];
  private replies: string[] = [];
  private images: Outcome['images'] = [];
  private customRequests: Outcome['customRequests'] = [];
  private alerts: string[] = [];

  constructor(private readonly scenario: Omit<Scenario, 'message'> = {}) {
    this.catalog = scenario.catalog ?? CATALOG;
    const history = scenario.history ?? [];
    this.messages = history.map((entry) => this.stored(entry.from === 'customer' ? 'in' : 'out', entry.text));
    this.agent = {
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
  }

  private stored(direction: 'in' | 'out', body: string): ChatMessage {
    this.clock += 60_000;
    return {
      id: `m${++this.sequence}`,
      tenantId: TENANT,
      conversationId: CONVERSATION,
      direction,
      sender: direction === 'in' ? 'contact' : 'agent',
      body,
      providerMessageId: null,
      createdAt: new Date(this.clock),
    };
  }

  /** The customer writes `text` and the agent answers (or stays quiet, when a person has the conversation). */
  async say(text: string): Promise<Outcome> {
    this.messages.push(this.stored('in', text));
    this.calls = [];
    this.replies = [];
    this.images = [];
    this.customRequests = [];
    this.alerts = [];
    await this.runTurn();
    const calls = this.calls;
    const outcome: Outcome = {
      replies: this.replies,
      text: this.replies.join('\n'),
      images: this.images,
      calls,
      called: (name) => calls.filter((call) => call.name === name),
      status: this.status,
      customRequests: this.customRequests,
      alerts: this.alerts,
    };
    this.turns.push(outcome);
    this.allCalls.push(...calls);
    this.allCustomRequests.push(...this.customRequests);
    this.allAlerts.push(...this.alerts);
    return outcome;
  }

  outcome(): ConversationOutcome {
    const allCalls = this.allCalls;
    return {
      turns: this.turns,
      turn: (index) => {
        const turn = this.turns[index];
        if (!turn) throw new Error(`the conversation has no turn ${index} (it has ${this.turns.length})`);
        return turn;
      },
      last: this.turns[this.turns.length - 1]!,
      text: this.turns.map((turn) => turn.text).filter(Boolean).join('\n'),
      calls: allCalls,
      called: (name) => allCalls.filter((call) => call.name === name),
      status: this.status,
      customRequests: this.allCustomRequests,
      alerts: this.allAlerts,
      orders: this.orders,
      messages: this.messages.map((message) => ({ from: message.direction === 'in' ? 'customer' : 'agent', text: message.body })),
    };
  }

  private async runTurn(): Promise<void> {
    const record = (entry: ToolCallRecord) => void this.calls.push(entry);
    const matches = (search?: string) => this.catalog.filter((entry) => !search || nameKey(`${entry.name} ${entry.brand}`).includes(nameKey(search)));
    const contactName = this.scenario.contactName === undefined ? 'Maria' : this.scenario.contactName;
    const now = () => new Date(this.clock);

    class RecordingToolbox extends AgentToolbox {
      override async execute(call: Parameters<AgentToolbox['execute']>[0]): Promise<string> {
        const output = await super.execute(call);
        record({ name: call.name, args: JSON.parse(call.arguments || '{}') as Record<string, unknown>, result: JSON.parse(output) as Record<string, unknown> });
        return output;
      }
    }

    const gateway = {
      sendText: async (_instance: string, _phone: string, text: string) => {
        this.replies.push(text);
        return { providerMessageId: null };
      },
      sendImage: async (_instance: string, _phone: string, url: string, caption: string | null) => {
        this.images.push({ url, caption });
        return { providerMessageId: null };
      },
    } as unknown as MessagingGateway;

    const conversations = {
      findById: async () => ({ id: CONVERSATION, tenantId: TENANT, channelId: CHANNEL, contactPhone: '5545999990000', contactName, status: this.status, lastMessageAt: now(), createdAt: NOW }),
      // Like the database: the most recent messages, oldest first
      listMessages: async (_id: string, limit: number) => this.messages.slice(-limit),
      countAgentMessagesSince: async () => 0,
      insertMessage: async (message: ChatMessage) => {
        this.clock += 1_000;
        this.messages.push(message);
        return true;
      },
      touch: async () => undefined,
      setStatus: async (_id: string, next: ConversationStatus) => {
        this.status = next;
      },
    } as never;

    const alertSink = { notify: async (_tenant: string, alert: { title: string; lines: string[] }) => void this.alerts.push([alert.title, ...alert.lines].join(' | ')) } as unknown as StaffAlerts;
    const hasOrder = () => Boolean(this.scenario.hasOrder) || this.orders.length > 0;

    const toolboxDeps: ToolboxDeps = {
      runner,
      catalog: {
        listPublished: async (_store: string, page: { search?: string; limit: number }) => matches(page.search).slice(0, page.limit),
        findPublished: async (_store: string, ids: string[]) => this.catalog.filter((entry) => ids.includes(entry.productId)),
      } as never,
      checkout: {
        execute: async (_slug: string, input: { items: unknown }) => {
          const items = (input.items as { productId: string; quantity: number }[]).map((item) => {
            const entry = this.catalog.find((candidate) => candidate.productId === item.productId)!;
            return { description: entry.name, quantity: item.quantity, unitPriceCents: entry.priceCents };
          });
          const order: PlacedOrder = {
            reference: 'A1B2C3D4',
            totalCents: items.reduce((sum, item) => sum + item.quantity * item.unitPriceCents, 0),
            items,
            checkoutUrl: PAY_LINK,
          };
          this.orders.push(order);
          return order as never;
        },
      },
      customers: { findByContact: async () => (hasOrder() ? { id: id(50) } : null) } as never,
      orders: {
        // The order the customer already had (paid and shipped), then the ones placed in this conversation, newest first
        listByCustomer: async () => [
          ...[...this.orders].reverse().map((order) => ({
            toSnapshot: () => ({
              id: 'a1b2c3d4-0000-4000-8000-000000000000',
              status: 'pending_payment',
              totalCents: order.totalCents,
              shipments: [],
            }),
          })),
          ...(this.scenario.hasOrder
            ? [
                {
                  toSnapshot: () => ({
                    id: 'a1b2c3d4-0000-4000-8000-000000000000',
                    status: 'paid',
                    totalCents: 45_000,
                    shipments: [{ status: 'shipped', carrier: 'Correios', trackingCode: TRACKING_CODE, estimatedDeliveryDate: '2030-03-12' }],
                  }),
                },
              ]
            : []),
        ],
      } as never,
      orderRequests: { insert: async (request: { items: { description: string; quantity: number }[] }) => void this.customRequests.push(request.items) } as never,
      conversations,
      alerts: alertSink,
      clock: { newId: () => `req-${++this.sequence}`, now },
      log: () => undefined,
    };

    const turn = new RunAgentTurn({
      runner,
      agents: { findById: async () => this.agent } as never,
      channels: { findById: async () => ({ id: CHANNEL, tenantId: TENANT, storeId: STORE, instanceName: 'ch-1', agentId: AGENT }) } as never,
      conversations,
      stores: { findById: async () => ({ id: STORE, name: 'Loja Foz', slug: 'loja-foz' }) } as never,
      llm: new PatientProvider(),
      gateway,
      toolbox: (ctx, enabled) => new RecordingToolbox(toolboxDeps, ctx, enabled),
      alerts: alertSink,
      clock: { newId: () => `msg-${++this.sequence}`, now },
      log: () => undefined,
    });
    await turn.execute(TENANT, CONVERSATION);
  }
}

/** Runs one agent turn against the real model and reports what the customer received and what the agent did. */
export async function converse(scenario: Scenario): Promise<Outcome> {
  const { message, ...setup } = scenario;
  return new Conversation(setup).say(message);
}

/** Runs a whole conversation: each customer message is answered by a real agent turn over everything said before. */
export async function converseTurns(setup: ConversationSetup): Promise<ConversationOutcome> {
  const { turns, ...rest } = setup;
  const conversation = new Conversation(rest);
  for (const message of turns) await conversation.say(message);
  return conversation.outcome();
}

/** A model's answer varies run to run: one retry separates flakiness from a real regression. */
export async function twice(run: () => Promise<void>): Promise<void> {
  const attempt = async () => {
    activeMeter.getStore()?.startAttempt();
    await run();
  };
  try {
    await attempt();
  } catch {
    await attempt();
  }
}

const suiteFile = path.basename(process.argv[1] ?? 'eval');

/** The eval suite of a file: skipped without a key, and its cost and latency are published when it ends. */
export function evalSuite(title: string, body: () => void): void {
  describe(title, { skip: hasLlmKey ? false : 'LLM_API_KEY is not set' }, () => {
    after(publishResults);
    body();
  });
}

/** One eval case (use `twice` inside for the retry): records the calls it made to the model, all attempts, since they are paid for. */
export function evalIt(name: string, body: () => Promise<void>): void {
  it(name, async () => {
    const meter = new CaseMeter();
    let passed = false;
    try {
      await activeMeter.run(meter, body);
      passed = true;
    } finally {
      saveCase(meter.toRecord(suiteFile, name, passed));
    }
  });
}

/** Prints this file's table, and refreshes `evals/results/latest.json` with every case of the run so far. */
function publishResults(): void {
  const records = readRun();
  const prices = pricesFromEnv();
  const own = records.filter((record) => record.file === suiteFile);
  if (own.length > 0) process.stdout.write(`\nCost and latency (${EVAL_MODEL}, ${suiteFile}):\n${renderTable(own, prices)}\n\n`);
  writeLatest(records, EVAL_MODEL, prices, budgetsFromEnv());
}
