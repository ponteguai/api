import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { TenantTransactionRunner } from '../../../shared/application/tenant-transaction-runner.port';
import type { EntitlementChecker } from '../../../shared/application/entitlements.port';
import { BusinessRuleError, NotFoundError, ValidationError } from '../../../shared/domain/errors';
import type { Page } from '../../../shared/domain/pagination';
import { assertCents, assertUuid, optionalText, requireText } from '../../../shared/domain/validation';
import type { CustomerRepository } from '../../customers/application/ports';
import { newCustomer } from '../../customers/domain/customer';
import type { OrderRepository } from '../../orders/application/ports';
import { Order, type OrderSnapshot } from '../../orders/domain/order';
import { applyAgentPatch, newAgent, type Agent, type AgentInput } from '../domain/agent';
import { NO_AUDIT, type AuditLogger } from '../../audit/application/audit';
import { AUDIT_ACTIONS, createdFields, deletedFields, fieldChanges } from '../../audit/domain/audit';
import type {
  Channel,
  ChannelIntegration,
  ChannelStatus,
  ChatMessage,
  Conversation,
  ConversationStatus,
  OrderRequest,
} from '../domain/conversation';
import type {
  AgentRepository,
  AiJobQueue,
  ChannelRepository,
  ConnectionState,
  ConversationRepository,
  MessagingGateway,
  OrderRequestRepository,
} from './ports';
import { NO_INSTANCE_TOKENS, type InstanceTokens } from './instance-tokens';
import type { QuoteNotice, QuoteNotifier } from './quote-notifier';

interface Clock {
  newId: () => string;
  now: () => Date;
}

const defaultClock: Clock = { newId: randomUUID, now: () => new Date() };

// ---------------------------------------------------------------- agents

export class CreateAgent {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly agents: AgentRepository,
    private readonly clock: Clock = defaultClock,
    private readonly audit: AuditLogger = NO_AUDIT,
    private readonly entitlements: EntitlementChecker | null = null,
  ) {}

  async execute(tenantId: string, input: AgentInput): Promise<Agent> {
    const agent = newAgent({ ...input, id: this.clock.newId(), tenantId }, this.clock.now());
    await this.runner.run(tenantId, async () => {
      await this.entitlements?.assertCanAddAgent(tenantId);
      await this.agents.insert(agent);
      await this.audit.record({
        tenantId,
        action: AUDIT_ACTIONS.agentCreated,
        entityType: 'agent',
        entityId: agent.id,
        summary: `Agent "${agent.name}" created`,
        changes: createdFields(agent, ['name', 'active', 'model', 'temperature', 'enabledTools', 'systemPrompt']),
      });
    });
    return agent;
  }
}

export class UpdateAgent {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly agents: AgentRepository,
    private readonly clock: Clock = defaultClock,
    private readonly audit: AuditLogger = NO_AUDIT,
  ) {}

  async execute(tenantId: string, agentId: string, patch: AgentInput): Promise<Agent> {
    assertUuid(agentId, 'agentId');
    return this.runner.run(tenantId, async () => {
      const agent = await this.agents.findById(agentId);
      if (!agent) throw new NotFoundError('Agent', agentId);
      const updated = applyAgentPatch(agent, patch, this.clock.now());
      await this.agents.update(updated);
      await this.audit.record({
        tenantId,
        action: AUDIT_ACTIONS.agentUpdated,
        entityType: 'agent',
        entityId: agent.id,
        summary: `Agent "${updated.name}" updated`,
        // Long free text (the prompt) is never copied: if it does not fit the cap only `truncated: true` is kept
        changes: fieldChanges(agent, updated, ['name', 'systemPrompt', 'model', 'temperature', 'enabledTools', 'active']),
      });
      return updated;
    });
  }
}

export class ListAgents {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly agents: AgentRepository,
  ) {}

  execute(tenantId: string): Promise<Agent[]> {
    return this.runner.run(tenantId, () => this.agents.list());
  }
}

export class DeleteAgent {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly agents: AgentRepository,
    private readonly audit: AuditLogger = NO_AUDIT,
  ) {}

  async execute(tenantId: string, agentId: string): Promise<void> {
    assertUuid(agentId, 'agentId');
    // Channels that used it simply stop being answered by an agent (foreign key sets agent_id to null)
    await this.runner.run(tenantId, async () => {
      const before = await this.agents.findById(agentId);
      const deleted = await this.agents.delete(agentId);
      if (!deleted) throw new NotFoundError('Agent', agentId);
      await this.audit.record({
        tenantId,
        action: AUDIT_ACTIONS.agentDeleted,
        entityType: 'agent',
        entityId: agentId,
        summary: 'Agent deleted',
        changes: before ? deletedFields(before, ['name', 'active', 'model', 'temperature', 'enabledTools', 'systemPrompt']) : null,
      });
    });
  }
}

// ---------------------------------------------------------------- channels

export type ChannelView = Omit<Channel, 'webhookSecretHash' | 'instanceTokenCiphertext'>;

export const toChannelView = ({ webhookSecretHash: _hidden, instanceTokenCiphertext: _token, ...channel }: Channel): ChannelView => channel;

export function hashWebhookSecret(secret: string): string {
  return createHash('sha256').update(secret).digest('hex');
}

export interface CreateChannelInput {
  storeId: unknown;
  name: unknown;
  integration: unknown;
  agentId?: unknown;
  cloud?: { accessToken: string; phoneNumberId: string; businessId?: string };
}

export class CreateChannel {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly channels: ChannelRepository,
    private readonly gateway: MessagingGateway,
    private readonly publicApiUrl: string | null,
    private readonly clock: Clock = defaultClock,
    private readonly audit: AuditLogger = NO_AUDIT,
    private readonly entitlements: EntitlementChecker | null = null,
    private readonly tokens: InstanceTokens = NO_INSTANCE_TOKENS,
    /** Set when Evolution is shared behind a gatekeeper: every instance name must start with it. */
    private readonly instancePrefix: string | null = null,
  ) {}

  async execute(
    tenantId: string,
    input: CreateChannelInput,
  ): Promise<{ channel: ChannelView; qrBase64: string | null; pairingCode: string | null }> {
    if (!this.publicApiUrl) throw new BusinessRuleError('PUBLIC_API_URL must be configured before connecting WhatsApp channels');
    assertUuid(input.storeId, 'storeId');
    if (input.agentId !== undefined && input.agentId !== null) assertUuid(input.agentId, 'agentId');
    if (input.integration !== 'baileys' && input.integration !== 'cloud') {
      throw new ValidationError('integration must be baileys or cloud');
    }
    const integration: ChannelIntegration = input.integration;
    if (integration === 'cloud' && !input.cloud) {
      throw new ValidationError('cloud credentials (accessToken, phoneNumberId) are required for the official integration');
    }

    const id = this.clock.newId();
    const secret = randomBytes(32).toString('base64url');
    const now = this.clock.now();
    const channel: Channel = {
      id,
      tenantId,
      storeId: input.storeId,
      name: requireText(input.name, 'name', 1, 100),
      provider: 'evolution',
      integration,
      instanceName: `${this.instancePrefix ?? 'ch-'}${id.replace(/-/g, '').slice(0, 24)}`,
      status: 'created',
      phoneNumber: null,
      webhookSecretHash: hashWebhookSecret(secret),
      instanceTokenCiphertext: null,
      agentId: (input.agentId) ?? null,
      createdAt: now,
      updatedAt: now,
    };

    // If the gateway rejects the instance the whole transaction rolls back and nothing is stored
    const { stored, ...qr } = await this.runner.run(tenantId, async () => {
      await this.entitlements?.assertCanAddChannel(tenantId);
      await this.channels.insert(channel);
      const { instanceToken, ...created } = await this.gateway.createInstance({
        instanceName: channel.instanceName,
        integration,
        webhookUrl: `${this.publicApiUrl}/webhooks/evolution/${channel.id}`,
        webhookSecret: secret,
        cloud: input.cloud,
      });
      try {
        const stored: Channel = { ...channel, instanceTokenCiphertext: await this.tokens.seal(tenantId, channel.id, instanceToken ?? null) };
        if (stored.instanceTokenCiphertext) await this.channels.update(stored);
        // No tokens, secrets or instance names: only what the channel is
        await this.audit.record({
          tenantId,
          storeId: channel.storeId,
          action: AUDIT_ACTIONS.channelCreated,
          entityType: 'channel',
          entityId: channel.id,
          summary: `Channel "${channel.name}" created (${integration})`,
          changes: createdFields(channel, ['name', 'provider', 'integration', 'agentId', 'storeId', 'status']),
        });
        return { ...created, stored };
      } catch (error) {
        // The transaction rolls back, so the instance would be left behind without a channel
        await this.gateway.deleteInstance(channel.instanceName).catch(() => undefined);
        throw error;
      }
    });
    return { channel: toChannelView(stored), ...qr };
  }
}

const STATUS_BY_STATE: Record<ConnectionState, ChannelStatus> = {
  open: 'connected',
  connecting: 'connecting',
  close: 'disconnected',
};

export class ListChannels {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly channels: ChannelRepository,
  ) {}

  async execute(tenantId: string): Promise<ChannelView[]> {
    return (await this.runner.run(tenantId, () => this.channels.list())).map(toChannelView);
  }
}

export class UpdateChannel {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly channels: ChannelRepository,
    private readonly clock: Clock = defaultClock,
    private readonly audit: AuditLogger = NO_AUDIT,
  ) {}

  async execute(tenantId: string, channelId: string, patch: { name?: unknown; agentId?: unknown }): Promise<ChannelView> {
    assertUuid(channelId, 'channelId');
    if (patch.agentId !== undefined && patch.agentId !== null) assertUuid(patch.agentId, 'agentId');
    return this.runner.run(tenantId, async () => {
      const channel = await this.channels.findById(channelId);
      if (!channel) throw new NotFoundError('Channel', channelId);
      const updated: Channel = {
        ...channel,
        name: patch.name === undefined ? channel.name : requireText(patch.name, 'name', 1, 100),
        agentId: patch.agentId === undefined ? channel.agentId : (patch.agentId as string | null),
        updatedAt: this.clock.now(),
      };
      await this.channels.update(updated);
      await this.audit.record({
        tenantId,
        storeId: channel.storeId,
        action: AUDIT_ACTIONS.channelUpdated,
        entityType: 'channel',
        entityId: channel.id,
        summary: `Channel "${updated.name}" updated`,
        changes: fieldChanges(channel, updated, ['name', 'agentId']),
      });
      return toChannelView(updated);
    });
  }
}

export class ConnectChannel {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly channels: ChannelRepository,
    private readonly gateway: MessagingGateway,
    private readonly clock: Clock = defaultClock,
    private readonly tokens: InstanceTokens = NO_INSTANCE_TOKENS,
  ) {}

  /** Returns a fresh QR code / pairing code and the current connection state. */
  async execute(tenantId: string, channelId: string): Promise<{ status: ChannelStatus; qrBase64: string | null; pairingCode: string | null }> {
    assertUuid(channelId, 'channelId');
    const channel = await this.runner.run(tenantId, () => this.channels.findById(channelId));
    if (!channel) throw new NotFoundError('Channel', channelId);

    const token = await this.tokens.open(channel);
    const state = await this.gateway.getState(channel.instanceName, token);
    const qr = state === 'open' ? { qrBase64: null, pairingCode: null } : await this.gateway.connect(channel.instanceName, token);
    const status = STATUS_BY_STATE[state];
    await this.runner.run(tenantId, () => this.channels.update({ ...channel, status, updatedAt: this.clock.now() }));
    return { status, ...qr };
  }
}

export class DeleteChannel {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly channels: ChannelRepository,
    private readonly gateway: MessagingGateway,
    private readonly audit: AuditLogger = NO_AUDIT,
  ) {}

  /** Removes the channel with its conversations and messages, and the WhatsApp instance. */
  async execute(tenantId: string, channelId: string): Promise<void> {
    assertUuid(channelId, 'channelId');
    const channel = await this.runner.run(tenantId, async () => {
      const found = await this.channels.findById(channelId);
      if (!found) throw new NotFoundError('Channel', channelId);
      await this.channels.delete(channelId);
      await this.audit.record({
        tenantId,
        storeId: found.storeId,
        action: AUDIT_ACTIONS.channelDeleted,
        entityType: 'channel',
        entityId: channelId,
        summary: `Channel "${found.name}" deleted`,
        changes: deletedFields(found, ['name', 'provider', 'integration', 'agentId', 'storeId', 'status']),
      });
      return found;
    });
    await this.gateway.deleteInstance(channel.instanceName).catch(() => undefined);
  }
}

// ---------------------------------------------------------------- conversations (staff side)

export class ListConversations {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly conversations: ConversationRepository,
  ) {}

  async execute(tenantId: string, filter: { status?: string; limit?: number; offset?: number } = {}): Promise<Page<Conversation>> {
    if (filter.status !== undefined && !['ai', 'human', 'closed'].includes(filter.status)) {
      throw new ValidationError('status must be one of: ai, human, closed');
    }
    const limit = Math.min(Math.max(filter.limit ?? 30, 1), 100);
    const offset = Math.max(filter.offset ?? 0, 0);
    const status = filter.status as ConversationStatus | undefined;
    return this.runner.run(tenantId, async () => ({
      items: await this.conversations.list({ status, limit, offset }),
      total: await this.conversations.count({ status }),
    }));
  }
}

export class GetConversationMessages {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly conversations: ConversationRepository,
  ) {}

  async execute(tenantId: string, conversationId: string, limit = 50): Promise<{ conversation: Conversation; messages: ChatMessage[] }> {
    assertUuid(conversationId, 'conversationId');
    return this.runner.run(tenantId, async () => {
      const conversation = await this.conversations.findById(conversationId);
      if (!conversation) throw new NotFoundError('Conversation', conversationId);
      return { conversation, messages: await this.conversations.listMessages(conversationId, Math.min(Math.max(limit, 1), 200)) };
    });
  }
}

export class SendStaffMessage {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly conversations: ConversationRepository,
    private readonly channels: ChannelRepository,
    private readonly gateway: MessagingGateway,
    private readonly clock: Clock = defaultClock,
    private readonly audit: AuditLogger = NO_AUDIT,
    private readonly tokens: InstanceTokens = NO_INSTANCE_TOKENS,
  ) {}

  /** A person answering takes the conversation over: the agent stops replying until it is resumed. */
  async execute(tenantId: string, conversationId: string, textInput: unknown): Promise<ChatMessage> {
    assertUuid(conversationId, 'conversationId');
    const text = requireText(textInput, 'text', 1, 2000);
    return this.runner.run(tenantId, async () => {
      const conversation = await this.conversations.findById(conversationId);
      if (!conversation) throw new NotFoundError('Conversation', conversationId);
      const channel = await this.channels.findById(conversation.channelId);
      if (!channel) throw new NotFoundError('Channel', conversation.channelId);

      await this.conversations.setStatus(conversation.id, 'human');
      const sent = await this.gateway.sendText(channel.instanceName, conversation.contactPhone, text, await this.tokens.open(channel));
      const message: ChatMessage = {
        id: this.clock.newId(),
        tenantId,
        conversationId,
        direction: 'out',
        sender: 'staff',
        body: text,
        providerMessageId: sent.providerMessageId,
        createdAt: this.clock.now(),
      };
      await this.conversations.insertMessage(message);
      await this.conversations.touch(conversationId, message.createdAt);
      // Never the message body or the contact's number
      await this.audit.record({
        tenantId,
        storeId: channel.storeId,
        action: AUDIT_ACTIONS.conversationStaffReplied,
        entityType: 'conversation',
        entityId: conversationId,
        summary: 'Staff replied in a conversation',
        changes: { status: { before: conversation.status, after: 'human' } },
      });
      return message;
    });
  }
}

export class SetConversationStatus {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly conversations: ConversationRepository,
    /** Handing a conversation back to the agent queues a turn, so pending customer messages get answered. */
    private readonly queue: AiJobQueue = { enqueue: () => Promise.resolve() },
    private readonly audit: AuditLogger = NO_AUDIT,
  ) {}

  async execute(tenantId: string, conversationId: string, status: unknown): Promise<void> {
    assertUuid(conversationId, 'conversationId');
    if (status !== 'ai' && status !== 'human' && status !== 'closed') throw new ValidationError('status must be one of: ai, human, closed');
    await this.runner.run(tenantId, async () => {
      const conversation = await this.conversations.findById(conversationId);
      if (!conversation) throw new NotFoundError('Conversation', conversationId);
      await this.conversations.setStatus(conversationId, status);
      if (status === 'ai') await this.queue.enqueue(tenantId, conversationId);
      await this.audit.record({
        tenantId,
        action: AUDIT_ACTIONS.conversationStatusChanged,
        entityType: 'conversation',
        entityId: conversationId,
        summary: `Conversation set to ${status}`,
        changes: { status: { before: conversation.status, after: status } },
      });
    });
  }
}

// ---------------------------------------------------------------- order requests (off-catalog orders)

export class ListOrderRequests {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly requests: OrderRequestRepository,
  ) {}

  async execute(tenantId: string, filter: { status?: string; limit?: number; offset?: number } = {}): Promise<Page<OrderRequest>> {
    if (filter.status !== undefined && !['pending', 'approved', 'rejected'].includes(filter.status)) {
      throw new ValidationError('status must be one of: pending, approved, rejected');
    }
    const status = filter.status as OrderRequest['status'] | undefined;
    const limit = Math.min(Math.max(filter.limit ?? 30, 1), 100);
    const offset = Math.max(filter.offset ?? 0, 0);
    return this.runner.run(tenantId, async () => ({
      items: await this.requests.list({ status, limit, offset }),
      total: await this.requests.count({ status }),
    }));
  }
}

export class GetOrderRequest {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly requests: OrderRequestRepository,
  ) {}

  async execute(tenantId: string, requestId: string): Promise<OrderRequest> {
    assertUuid(requestId, 'requestId');
    const request = await this.runner.run(tenantId, () => this.requests.findById(requestId));
    if (!request) throw new NotFoundError('Order request', requestId);
    return request;
  }
}

export type ApprovedOrderRequest = OrderSnapshot & {
  /** What happened to the message that carries the quote to the customer (`skipped` when it was not asked for or there is nobody to tell). */
  customerNotification: QuoteNotice;
};

export class ApproveOrderRequest {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly requests: OrderRequestRepository,
    private readonly customers: CustomerRepository,
    private readonly orders: OrderRepository,
    private readonly clock: Clock = defaultClock,
    private readonly audit: AuditLogger = NO_AUDIT,
    private readonly quotes: QuoteNotifier | null = null,
  ) {}

  /**
   * Staff price every requested item; approving creates the real order (pending payment). The customer who asked for it on
   * WhatsApp is then sent the quote, with the payment link when the store has a gateway, unless `notifyCustomer` is false.
   */
  async execute(tenantId: string, requestId: string, input: { unitPricesCents: unknown; notifyCustomer?: unknown }): Promise<ApprovedOrderRequest> {
    assertUuid(requestId, 'requestId');
    if (input.notifyCustomer !== undefined && typeof input.notifyCustomer !== 'boolean') throw new ValidationError('notifyCustomer must be true or false');
    const notify = input.notifyCustomer !== false;

    const approved = await this.runner.run(tenantId, async () => {
      const request = await this.requests.findById(requestId, { forUpdate: true });
      if (!request) throw new NotFoundError('Order request', requestId);
      if (request.status !== 'pending') throw new BusinessRuleError(`request is already ${request.status}`);

      const prices = input.unitPricesCents;
      if (!Array.isArray(prices) || prices.length !== request.items.length) {
        throw new ValidationError(`provide one price per item (${request.items.length})`);
      }
      prices.forEach((price, index) => assertCents(price, `unitPricesCents[${index}]`));

      const now = this.clock.now();
      const draft = newCustomer(
        { id: this.clock.newId(), tenantId, name: request.contactName ?? request.contactPhone, phone: `+${request.contactPhone}`, kind: 'retail' },
        now,
      );
      const customer = (await this.customers.findByContact({ email: null, phone: request.contactPhone })) ?? draft;
      if (customer === draft) await this.customers.insert(draft);

      const order = Order.create(
        {
          id: this.clock.newId(),
          tenantId,
          storeId: request.storeId,
          customerId: customer.id,
          notes: request.notes,
          items: request.items.map((item, index) => ({
            productId: null,
            description: item.description,
            quantity: item.quantity,
            unitPriceCents: prices[index] as number,
          })),
        },
        this.clock.newId,
        now,
      );
      await this.orders.insert(order, { source: 'quote', conversationId: request.conversationId });
      await this.requests.resolve(request.id, 'approved', order.id, now);
      await this.audit.record({
        tenantId,
        storeId: request.storeId,
        action: AUDIT_ACTIONS.orderRequestApproved,
        entityType: 'order_request',
        entityId: request.id,
        summary: 'Order request approved and turned into an order',
        changes: { status: { before: 'pending', after: 'approved' }, orderId: { after: order.id } },
      });
      return { request, snapshot: order.toSnapshot() };
    });

    // After the commit: a messaging or payment provider problem must never undo the approval
    const customerNotification: QuoteNotice = notify && this.quotes ? await this.quotes.quoteReady({ tenantId, request: approved.request, order: approved.snapshot }) : 'skipped';
    return { ...approved.snapshot, customerNotification };
  }
}

export class RejectOrderRequest {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly requests: OrderRequestRepository,
    private readonly clock: Clock = defaultClock,
    private readonly audit: AuditLogger = NO_AUDIT,
  ) {}

  async execute(tenantId: string, requestId: string, input: { note?: unknown } = {}): Promise<void> {
    assertUuid(requestId, 'requestId');
    const note = optionalText(input.note, 'note', 300);
    await this.runner.run(tenantId, async () => {
      const request = await this.requests.findById(requestId, { forUpdate: true });
      if (!request) throw new NotFoundError('Order request', requestId);
      if (request.status !== 'pending') throw new BusinessRuleError(`request is already ${request.status}`);
      await this.requests.resolve(requestId, 'rejected', null, this.clock.now());
      await this.audit.record({
        tenantId,
        storeId: request.storeId,
        action: AUDIT_ACTIONS.orderRequestRejected,
        entityType: 'order_request',
        entityId: requestId,
        // The reason lives only in the audit summary (scrubbed, one line): the request itself has no field for it
        summary: note ? `Order request rejected: ${note}` : 'Order request rejected',
        changes: { status: { before: 'pending', after: 'rejected' } },
      });
    });
  }
}
