import { createHash, randomUUID } from 'node:crypto';
import type { z } from 'zod';
import type { TenantTransactionRunner } from '../../../shared/application/tenant-transaction-runner.port';
import type { EntitlementChecker } from '../../../shared/application/entitlements.port';
import type { StaffAlerts } from '../../../shared/application/staff-alerts.port';
import type { BuyerWhatsapp } from '../../../shared/application/buyer-whatsapp.port';
import { HandoffAlerter } from './handoff-alert';
import { DomainError } from '../../../shared/domain/errors';
import { isUuid } from '../../../shared/domain/validation';
import type { CustomerRepository } from '../../customers/application/ports';
import type { OrderRepository } from '../../orders/application/ports';
import type { StoreCatalogRepository } from '../../storefront/application/ports';
import type { StorefrontCheckout } from '../../storefront/application/use-cases';
import { priceCart } from '../../storefront/domain/cart';
import type { StoreRepository } from '../../tenancy/application/ports';
import type { Agent, AgentTool } from '../domain/agent';
import {
  AI_CONTEXT_MESSAGES,
  MAX_AGENT_REPLIES_PER_HOUR,
  MAX_TOOL_ROUNDS,
  agentMayReply,
  type ChatMessage,
  type Conversation,
  type OrderRequest,
} from '../domain/conversation';
import { buildSystemPrompt } from '../domain/prompt';
import { isRuntimeTool, MAX_PHOTOS_PER_REPLY, runtimeTools, toolArguments, toolSpecs, type RuntimeTool } from '../domain/tools';
import { toWhatsAppText } from '../domain/whatsapp-text';
import { MEDIA_PLACEHOLDER } from './inbound-use-cases';
import type { InstanceTokens } from './instance-tokens';
import type {
  AgentRepository,
  ChannelRepository,
  ConversationRepository,
  LlmMessage,
  LlmProvider,
  LlmToolCall,
  MessagingGateway,
  OrderRequestRepository,
} from './ports';

interface Clock {
  newId: () => string;
  now: () => Date;
}

const defaultClock: Clock = { newId: randomUUID, now: () => new Date() };

const brl = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });
const money = (cents: number) => brl.format(cents / 100);

export const MEDIA_REPLY = 'No momento consigo ler apenas mensagens de texto. Pode escrever sua dúvida? 😊';
export const HANDOFF_REPLY = 'Vou chamar um atendente para continuar com você. Um instante, por favor.';
const MAX_REPLY_LENGTH = 3500;

export interface ToolContext {
  tenantId: string;
  storeId: string;
  storeSlug: string;
  conversationId: string;
  contactPhone: string;
  contactName: string | null;
  /** The store's staff number for handoff alerts on WhatsApp, when it has one. */
  handoffAlertPhone?: string | null;
}

export interface ToolboxDeps {
  runner: TenantTransactionRunner;
  catalog: StoreCatalogRepository;
  checkout: Pick<StorefrontCheckout, 'execute'>;
  customers: CustomerRepository;
  orders: OrderRepository;
  orderRequests: OrderRequestRepository;
  conversations: ConversationRepository;
  /** Warns the store's owners and admins (e-mail). Optional; failures never affect the conversation. */
  alerts?: StaffAlerts;
  /** Sends the handoff alert to the store's staff number on WhatsApp. Optional. */
  whatsapp?: BuyerWhatsapp;
  /** Dashboard base URL for the links in the alerts. */
  appUrl?: string | null;
  clock?: Clock;
  log: (message: string, error?: unknown) => void;
}

type Args<K extends RuntimeTool> = z.infer<(typeof toolArguments)[K]>;

/** One product's photos, queued by send_product_photos and delivered after the reply text. */
export interface ProductPhotos {
  productId: string;
  /** Sent with the first photo: name and price. */
  caption: string;
  imageUrls: string[];
}

const contactLabel = (ctx: Pick<ToolContext, 'contactName' | 'contactPhone'>) =>
  `${ctx.contactName ?? 'Cliente'} (+${ctx.contactPhone})`;

interface ResolvedItems {
  resolved: { productId: string; quantity: number }[];
  unresolved: { reference: string; candidates: { productId: string; name: string; price: string }[] }[];
}

/** Case, accent and spacing insensitive name comparison ("Perfume 1" = "perfume  1"). */
const nameKey = (value: string) => value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
const sameName = (a: string, b: string) => nameKey(a) === nameKey(b);

/**
 * The agent's hands. It is bound to one tenant, store and contact: the model only supplies the values in the tool
 * arguments (products, quantities, free text) and can never reach another customer's data. Failures become tool
 * results the model can react to; they never throw.
 */
export class AgentToolbox {
  /** Set when the agent transferred the conversation, so its closing message is still delivered. */
  handedOff = false;
  /** Photos to send after the reply, grouped by product, in the order the model asked for them. */
  readonly photos: ProductPhotos[] = [];
  private readonly clock: Clock;
  private readonly handoffAlerter: HandoffAlerter;

  constructor(
    private readonly deps: ToolboxDeps,
    private readonly ctx: ToolContext,
    private readonly enabled: readonly AgentTool[],
  ) {
    this.clock = deps.clock ?? defaultClock;
    this.handoffAlerter = new HandoffAlerter({ runner: deps.runner, conversations: deps.conversations, alerts: deps.alerts, whatsapp: deps.whatsapp, appUrl: deps.appUrl, log: deps.log });
  }

  async execute(call: LlmToolCall): Promise<string> {
    try {
      return JSON.stringify(await this.run(call));
    } catch (error) {
      if (error instanceof DomainError) return JSON.stringify({ error: error.message });
      this.deps.log(`tool ${call.name} failed`, error);
      return JSON.stringify({ error: 'temporary failure; try again or hand the conversation to a person' });
    }
  }

  private async run(call: LlmToolCall): Promise<unknown> {
    if (!isRuntimeTool(call.name) || !runtimeTools(this.enabled).includes(call.name)) return { error: `tool ${call.name} is not available` };

    let raw: unknown;
    try {
      raw = call.arguments ? JSON.parse(call.arguments) : {};
    } catch {
      return { error: 'arguments must be valid JSON' };
    }
    const parsed = toolArguments[call.name].safeParse(raw);
    if (!parsed.success) {
      return { error: 'invalid arguments', details: parsed.error.issues.map((issue) => `${issue.path.join('.') || 'arguments'}: ${issue.message}`) };
    }

    switch (call.name) {
      case 'search_catalog':
        return this.searchCatalog(parsed.data as Args<'search_catalog'>);
      case 'quote_cart':
        return this.quoteCart(parsed.data as Args<'quote_cart'>);
      case 'create_order':
        return this.createOrder(parsed.data as Args<'create_order'>);
      case 'get_order_status':
        return this.orderStatus();
      case 'request_custom_order':
        return this.requestCustomOrder(parsed.data as Args<'request_custom_order'>);
      case 'handoff_to_human':
        return this.handoff(parsed.data as Args<'handoff_to_human'>);
      case 'send_product_photos':
        return this.queuePhotos(parsed.data as Args<'send_product_photos'>);
    }
  }

  private async searchCatalog(args: Args<'search_catalog'>) {
    const products = await this.deps.runner.run(this.ctx.tenantId, () =>
      this.deps.catalog.listPublished(this.ctx.storeId, { limit: args.limit ?? 5, offset: 0, search: args.query?.trim() || undefined }),
    );
    return {
      products: products.map((product) => ({
        productId: product.productId,
        name: product.name,
        brand: product.brand,
        price: money(product.priceCents),
        description: product.description?.slice(0, 200) ?? null,
        photos: product.imageUrls.length,
      })),
      note: products.length === 0 ? 'no matching products' : undefined,
    };
  }

  /**
   * Maps what the model sent as productId to published products. Models lose the ids between messages and often send
   * the product name instead: a name is accepted when it identifies exactly one product (exact name, or the only match).
   */
  private async resolveItems(items: readonly { productId: string; quantity: number }[]): Promise<ResolvedItems> {
    return this.deps.runner.run(this.ctx.tenantId, async () => {
      const references = items.map((item) => item.productId.trim());
      const found = await this.deps.catalog.findPublished(this.ctx.storeId, [...new Set(references.filter(isUuid))]);
      const byId = new Map(found.map((entry) => [entry.productId, entry]));
      const resolved: { productId: string; quantity: number }[] = [];
      const unresolved: ResolvedItems['unresolved'] = [];
      for (const [index, item] of items.entries()) {
        const reference = references[index]!;
        if (byId.has(reference)) {
          resolved.push({ productId: reference, quantity: item.quantity });
          continue;
        }
        const search = reference.replace(/\s+/g, ' ');
        const matches = isUuid(reference) ? [] : await this.deps.catalog.listPublished(this.ctx.storeId, { limit: 5, offset: 0, search });
        const exact = matches.filter((entry) => sameName(entry.name, reference));
        const pick = exact.length === 1 ? exact[0] : matches.length === 1 ? matches[0] : undefined;
        if (pick) resolved.push({ productId: pick.productId, quantity: item.quantity });
        else unresolved.push({ reference, candidates: matches.map((entry) => ({ productId: entry.productId, name: entry.name, price: money(entry.priceCents) })) });
      }
      return { resolved, unresolved };
    });
  }

  private unresolvedResult(unresolved: ResolvedItems['unresolved']) {
    return {
      error: 'some products are not available in this store or were not identified',
      unresolved,
      hint: 'Call again with the productId of one of the candidates, or call search_catalog. If none fits, ask the customer which product they mean.',
    };
  }

  private async quoteCart(args: Args<'quote_cart'>) {
    const { resolved, unresolved } = await this.resolveItems(args.items);
    if (unresolved.length > 0) return this.unresolvedResult(unresolved);
    const entries = await this.deps.runner.run(this.ctx.tenantId, () =>
      this.deps.catalog.findPublished(this.ctx.storeId, [...new Set(resolved.map((item) => item.productId))]),
    );
    const cart = priceCart(resolved, new Map(entries.map((entry) => [entry.productId, entry])));
    return {
      lines: cart.lines.map((line) => ({ productId: line.productId, name: line.name, quantity: line.quantity, unitPrice: money(line.unitPriceCents), total: money(line.lineTotalCents) })),
      total: money(cart.totalCents),
    };
  }

  private async createOrder(args: Args<'create_order'>) {
    const { resolved, unresolved } = await this.resolveItems(args.items);
    if (unresolved.length > 0) return this.unresolvedResult(unresolved);
    // Repeating the same call within a short window returns the same order instead of creating another
    const bucket = Math.floor(this.clock.now().getTime() / (10 * 60_000));
    const signature = JSON.stringify([...resolved].sort((a, b) => a.productId.localeCompare(b.productId)));
    const idempotencyKey = createHash('sha256').update(`${this.ctx.conversationId}:${bucket}:${signature}`).digest('hex').slice(0, 40);

    const result = await this.deps.checkout.execute(this.ctx.storeSlug, {
      items: resolved,
      customer: { name: args.customerName ?? this.ctx.contactName ?? 'Cliente WhatsApp', phone: this.ctx.contactPhone },
      idempotencyKey,
      origin: { source: 'agent', conversationId: this.ctx.conversationId },
    });
    return {
      orderReference: result.reference,
      total: money(result.totalCents),
      items: result.items.map((item) => ({ description: item.description, quantity: item.quantity, unitPrice: money(item.unitPriceCents) })),
      paymentLink: result.checkoutUrl,
      note: result.checkoutUrl
        ? 'Share the payment link with the customer.'
        : 'The order was registered but the payment link is not available yet; tell the customer you will send it shortly.',
    };
  }

  private async queuePhotos(args: Args<'send_product_photos'>) {
    const { resolved, unresolved } = await this.resolveItems(args.products.map((product) => ({ productId: product, quantity: 1 })));
    if (unresolved.length > 0) return this.unresolvedResult(unresolved);
    const ids = [...new Set(resolved.map((item) => item.productId))];
    const entries = await this.deps.runner.run(this.ctx.tenantId, () => this.deps.catalog.findPublished(this.ctx.storeId, ids));
    const byId = new Map(entries.map((entry) => [entry.productId, entry]));

    const queued: { name: string; photos: number }[] = [];
    const noPhoto: string[] = [];
    const skipped: string[] = [];
    let total = this.photos.reduce((sum, group) => sum + group.imageUrls.length, 0);
    for (const id of ids) {
      const entry = byId.get(id);
      if (!entry) continue;
      if (this.photos.some((group) => group.productId === id)) continue;
      if (entry.imageUrls.length === 0) {
        noPhoto.push(entry.name);
        continue;
      }
      if (total + entry.imageUrls.length > MAX_PHOTOS_PER_REPLY) {
        skipped.push(entry.name);
        continue;
      }
      total += entry.imageUrls.length;
      this.photos.push({ productId: id, caption: `${entry.name} · ${money(entry.priceCents)}`, imageUrls: [...entry.imageUrls] });
      queued.push({ name: entry.name, photos: entry.imageUrls.length });
    }
    return {
      queued,
      noPhoto: noPhoto.length > 0 ? noPhoto : undefined,
      skipped: skipped.length > 0 ? skipped : undefined,
      note:
        queued.length > 0
          ? 'The photos are sent right after your reply, grouped by product with name and price. Write a short message to go with them; do not paste links.'
          : 'No photo will be sent.',
      ...(skipped.length > 0 ? { limit: `At most ${MAX_PHOTOS_PER_REPLY} photos per reply: offer to send the skipped products next.` } : {}),
    };
  }

  private async orderStatus() {
    return this.deps.runner.run(this.ctx.tenantId, async () => {
      const customer = await this.deps.customers.findByContact({ email: null, phone: this.ctx.contactPhone });
      if (!customer) return { orders: [], note: 'this customer has no orders yet' };
      const orders = await this.deps.orders.listByCustomer(customer.id, 3);
      return {
        orders: orders.map((order) => {
          const snapshot = order.toSnapshot();
          return {
            reference: snapshot.id.slice(0, 8).toUpperCase(),
            status: snapshot.status,
            total: money(snapshot.totalCents),
            shipments: snapshot.shipments
              .filter((shipment) => shipment.status !== 'cancelled')
              .map((shipment) => ({
                status: shipment.status,
                carrier: shipment.carrier,
                trackingCode: shipment.trackingCode,
                estimatedDelivery: shipment.estimatedDeliveryDate,
              })),
          };
        }),
      };
    });
  }

  private async requestCustomOrder(args: Args<'request_custom_order'>) {
    const request: OrderRequest = {
      id: this.clock.newId(),
      tenantId: this.ctx.tenantId,
      storeId: this.ctx.storeId,
      conversationId: this.ctx.conversationId,
      contactPhone: this.ctx.contactPhone,
      contactName: this.ctx.contactName,
      items: args.items,
      notes: args.notes ?? null,
      status: 'pending',
      orderId: null,
      resolvedAt: null,
      createdAt: this.clock.now(),
    };
    await this.deps.runner.run(this.ctx.tenantId, () => this.deps.orderRequests.insert(request));
    void this.deps.alerts?.notify(this.ctx.tenantId, {
      title: 'Nova solicitação de pedido fora do catálogo',
      lines: [
        `Cliente: ${contactLabel(this.ctx)}`,
        ...args.items.map((item) => `${item.quantity} x ${item.description}${item.notes ? ` (${item.notes})` : ''}`),
        ...(args.notes ? [`Observações: ${args.notes}`] : []),
        'Defina os preços e aprove para gerar o pedido.',
      ],
      actionPath: '/order-requests',
      actionLabel: 'Ver solicitações',
    });
    return { registered: true, reference: request.id.slice(0, 8).toUpperCase(), note: 'The request was created. Tell the customer, in the first person, that you registered it and that they should wait while you return with the quote ("Aguarde que retorno com a cotação"). Do not say anyone from the team will answer, and do not promise a price or availability.' };
  }

  private async handoff(args: Args<'handoff_to_human'>) {
    await this.deps.runner.run(this.ctx.tenantId, () => this.deps.conversations.setStatus(this.ctx.conversationId, 'human'));
    this.handedOff = true;
    void this.handoffAlerter.notify({
      tenantId: this.ctx.tenantId,
      storeId: this.ctx.storeId,
      conversationId: this.ctx.conversationId,
      contactName: this.ctx.contactName,
      contactPhone: this.ctx.contactPhone,
      handoffAlertPhone: this.ctx.handoffAlertPhone,
      reason: args.reason,
      summary: args.summary,
    });
    return { transferred: true, note: 'Tell the customer a person will continue the conversation.' };
  }
}

export interface RunAgentTurnDeps {
  runner: TenantTransactionRunner;
  agents: AgentRepository;
  channels: ChannelRepository;
  conversations: ConversationRepository;
  stores: StoreRepository;
  /** null when no language model is configured: conversations are stored but not answered. */
  llm: LlmProvider | null;
  gateway: MessagingGateway;
  toolbox: (ctx: ToolContext, enabled: readonly AgentTool[]) => AgentToolbox;
  alerts?: StaffAlerts;
  /** Sends the handoff alert to the store's staff number on WhatsApp. Optional. */
  whatsapp?: BuyerWhatsapp;
  /** Dashboard base URL for the links in the alerts. */
  appUrl?: string | null;
  /** Plan limit on the agent's replies per month. Absent: no limit. */
  entitlements?: Pick<EntitlementChecker, 'aiRepliesAvailable'>;
  /** Opens the channel's own WhatsApp credential (shared Evolution behind a gatekeeper). Absent: channels have none. */
  tokens?: InstanceTokens;
  clock?: Clock;
  log: (message: string, error?: unknown) => void;
}

interface TurnContext {
  conversation: Conversation;
  instanceName: string;
  agent: Agent;
  history: ChatMessage[];
  store: { id: string; name: string; slug: string; handoffAlertPhone: string | null };
}

/** One AI turn: reads the conversation, lets the model use its tools, and delivers the reply. */
export class RunAgentTurn {
  private readonly clock: Clock;
  private readonly handoffAlerter: HandoffAlerter;

  constructor(private readonly deps: RunAgentTurnDeps) {
    this.clock = deps.clock ?? defaultClock;
    this.handoffAlerter = new HandoffAlerter({ runner: deps.runner, conversations: deps.conversations, alerts: deps.alerts, whatsapp: deps.whatsapp, appUrl: deps.appUrl, log: deps.log });
  }

  async execute(tenantId: string, conversationId: string): Promise<void> {
    if (!this.deps.llm) return;

    const loaded = await this.deps.runner.run(tenantId, () => this.load(tenantId, conversationId));
    if (!loaded) return;
    if (loaded === 'rate_limited') {
      await this.reply(tenantId, conversationId, HANDOFF_REPLY, { handoff: 'Limite de respostas automáticas por hora atingido.' });
      return;
    }
    // The plan's monthly allowance of AI replies is used up: a person takes over (and the staff is warned) instead of the model answering
    if (this.deps.entitlements && !(await this.deps.entitlements.aiRepliesAvailable(tenantId))) {
      await this.reply(tenantId, conversationId, HANDOFF_REPLY, {
        handoff: 'O limite mensal de respostas automáticas do plano foi atingido. Faça upgrade do plano para reativar o agente.',
      });
      return;
    }

    const lastInbound = loaded.history[loaded.history.length - 1]!;
    if (lastInbound.body === MEDIA_PLACEHOLDER) {
      await this.reply(tenantId, conversationId, MEDIA_REPLY);
      return;
    }

    const { conversation, agent, store } = loaded;
    const toolbox = this.deps.toolbox(
      {
        tenantId,
        storeId: store.id,
        storeSlug: store.slug,
        conversationId,
        contactPhone: conversation.contactPhone,
        contactName: conversation.contactName,
        handoffAlertPhone: store.handoffAlertPhone,
      },
      agent.enabledTools,
    );

    const messages: LlmMessage[] = [
      {
        role: 'system',
        content: buildSystemPrompt({
          storeName: store.name,
          agentName: agent.name,
          instructions: agent.systemPrompt,
          tools: agent.enabledTools,
          now: this.clock.now(),
        }),
      },
      ...loaded.history.map((message): LlmMessage => ({ role: message.sender === 'contact' ? 'user' : 'assistant', content: message.body })),
    ];
    const tools = toolSpecs(agent.enabledTools);

    let finalText: string | null = null;
    for (let round = 0; round < MAX_TOOL_ROUNDS && finalText === null; round++) {
      const response = await this.deps.llm.complete({ model: agent.model, temperature: agent.temperature, messages, tools });
      if (response.toolCalls.length === 0) {
        finalText = response.text;
        break;
      }
      messages.push({ role: 'assistant', content: response.text, toolCalls: response.toolCalls });
      for (const call of response.toolCalls) {
        messages.push({ role: 'tool', toolCallId: call.id, content: await toolbox.execute(call) });
      }
    }

    if (finalText === null) {
      this.deps.log(`agent ${agent.id} did not finish within ${MAX_TOOL_ROUNDS} tool rounds`);
      await this.reply(tenantId, conversationId, HANDOFF_REPLY, { handoff: 'O agente não conseguiu concluir a resposta.' });
      return;
    }
    await this.reply(tenantId, conversationId, toWhatsAppText(finalText), { allowHandedOff: toolbox.handedOff });
    if (toolbox.photos.length > 0) await this.sendPhotos(tenantId, conversationId, toolbox.photos, toolbox.handedOff);
  }

  /**
   * Delivers the queued product photos after the reply, grouped by product (the first photo of each carries its name and
   * price). A photo the gateway cannot send is replaced by its link at the end, so the customer still gets it.
   */
  private async sendPhotos(tenantId: string, conversationId: string, groups: readonly ProductPhotos[], allowHandedOff: boolean): Promise<void> {
    const failed: string[] = [];
    for (const group of groups) {
      for (const [index, url] of group.imageUrls.entries()) {
        const delivered = await this.deps.runner.run(tenantId, async () => {
          const conversation = await this.deps.conversations.findById(conversationId);
          if (!conversation || (conversation.status !== 'ai' && !allowHandedOff)) return 'stop' as const;
          const channel = await this.deps.channels.findById(conversation.channelId);
          if (!channel) return 'stop' as const;
          try {
            const sent = await this.deps.gateway.sendImage(channel.instanceName, conversation.contactPhone, url, index === 0 ? group.caption : null, await this.deps.tokens?.open(channel));
            const now = this.clock.now();
            const position = group.imageUrls.length > 1 ? ` (${index + 1}/${group.imageUrls.length})` : '';
            await this.deps.conversations.insertMessage({
              id: this.clock.newId(),
              tenantId,
              conversationId,
              direction: 'out',
              sender: 'agent',
              body: `📷 ${group.caption}${position}`,
              providerMessageId: sent.providerMessageId,
              createdAt: now,
            });
            await this.deps.conversations.touch(conversationId, now);
            return 'sent' as const;
          } catch (error) {
            this.deps.log('could not send a product photo', error);
            return 'failed' as const;
          }
        });
        if (delivered === 'stop') return;
        if (delivered === 'failed') failed.push(`${group.caption}: ${url}`);
      }
    }
    if (failed.length > 0) await this.reply(tenantId, conversationId, `Fotos:\n${failed.join('\n')}`, { allowHandedOff });
  }

  /**
   * The turn failed for good (e.g. the language model kept rejecting it): tell the customer a person will answer and
   * hand the conversation to the team, instead of leaving the last message unanswered. The worker already alerts the staff.
   */
  async giveUp(tenantId: string, conversationId: string): Promise<void> {
    const pending = await this.deps.runner.run(tenantId, async () => {
      const conversation = await this.deps.conversations.findById(conversationId);
      if (!conversation || conversation.status !== 'ai') return false;
      const [last] = (await this.deps.conversations.listMessages(conversationId, 1)).slice(-1);
      return last?.direction === 'in';
    });
    if (!pending) return;
    await this.reply(tenantId, conversationId, HANDOFF_REPLY);
    await this.deps.runner.run(tenantId, () => this.deps.conversations.setStatus(conversationId, 'human'));
  }

  private async load(tenantId: string, conversationId: string): Promise<TurnContext | 'rate_limited' | null> {
    const { conversations, channels, agents, stores } = this.deps;
    const conversation = await conversations.findById(conversationId);
    if (!conversation) return null;
    const channel = await channels.findById(conversation.channelId);
    const agent = channel?.agentId ? await agents.findById(channel.agentId) : null;
    if (!channel || !agent || !agentMayReply(conversation, agent)) return null;

    const history = await conversations.listMessages(conversationId, AI_CONTEXT_MESSAGES);
    const last = history[history.length - 1];
    if (!last || last.direction !== 'in') return null; // already answered

    const hourAgo = new Date(this.clock.now().getTime() - 60 * 60_000);
    if ((await conversations.countAgentMessagesSince(conversationId, hourAgo)) >= MAX_AGENT_REPLIES_PER_HOUR) return 'rate_limited';

    const store = await stores.findById(channel.storeId);
    if (!store) return null;
    return { conversation, instanceName: channel.instanceName, agent, history, store: { id: store.id, name: store.name, slug: store.slug, handoffAlertPhone: store.handoffAlertPhone ?? null } };
  }

  /** Delivers a message unless a person took the conversation over while the model was thinking. */
  private async reply(
    tenantId: string,
    conversationId: string,
    text: string,
    options: { handoff?: string; allowHandedOff?: boolean } = {},
  ): Promise<void> {
    const alert = await this.deps.runner.run(tenantId, async () => {
      const conversation = await this.deps.conversations.findById(conversationId);
      if (!conversation) return null;
      if (conversation.status !== 'ai' && !options.allowHandedOff) return null;
      const channel = await this.deps.channels.findById(conversation.channelId);
      if (!channel) return null;

      const body = text.trim().slice(0, MAX_REPLY_LENGTH);
      const sent = await this.deps.gateway.sendText(channel.instanceName, conversation.contactPhone, body, await this.deps.tokens?.open(channel));
      const now = this.clock.now();
      await this.deps.conversations.insertMessage({
        id: this.clock.newId(),
        tenantId,
        conversationId,
        direction: 'out',
        sender: 'agent',
        body,
        providerMessageId: sent.providerMessageId,
        createdAt: now,
      });
      await this.deps.conversations.touch(conversationId, now);
      if (!options.handoff) return null;
      await this.deps.conversations.setStatus(conversationId, 'human');
      const store = await this.deps.stores.findById(channel.storeId);
      return {
        tenantId,
        storeId: channel.storeId,
        conversationId,
        contactName: conversation.contactName,
        contactPhone: conversation.contactPhone,
        handoffAlertPhone: store?.handoffAlertPhone ?? null,
        reason: options.handoff,
      };
    });
    // After the commit: the alert reads the conversation in its own transaction
    if (alert) void this.handoffAlerter.notify(alert);
  }
}
