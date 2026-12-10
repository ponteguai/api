import { Inject, Injectable } from '@nestjs/common';
import { and, asc, count, desc, eq, gte, sql } from 'drizzle-orm';
import { ConflictError, NotFoundError } from '../../../shared/domain/errors';
import { isForeignKeyViolation, isUniqueViolation } from '../../../shared/infrastructure/persistence/pg-errors';
import * as schema from '../../../shared/infrastructure/persistence/schema';
import { TenantDatabase } from '../../../shared/infrastructure/persistence/tenant-database';
import type { Agent, AgentTool } from '../domain/agent';
import type {
  Channel,
  ChannelIntegration,
  ChannelStatus,
  ChatMessage,
  Conversation,
  ConversationStatus,
  MessageSender,
  OrderRequest,
} from '../domain/conversation';
import type { AgentRepository, ChannelRepository, ConversationRepository, OrderRequestRepository } from '../application/ports';

const toAgent = (row: typeof schema.agents.$inferSelect): Agent => ({ ...row, enabledTools: row.enabledTools as AgentTool[] });

const toChannel = (row: typeof schema.channels.$inferSelect): Channel => ({
  ...row,
  provider: 'evolution',
  integration: row.integration as ChannelIntegration,
  status: row.status as ChannelStatus,
});

const toConversation = (row: typeof schema.conversations.$inferSelect): Conversation => ({
  ...row,
  status: row.status as ConversationStatus,
});

const toMessage = (row: typeof schema.messages.$inferSelect): ChatMessage => ({
  ...row,
  direction: row.direction as 'in' | 'out',
  sender: row.sender as MessageSender,
});

const toOrderRequest = (row: typeof schema.orderRequests.$inferSelect): OrderRequest => ({
  ...row,
  status: row.status as OrderRequest['status'],
});

@Injectable()
export class DrizzleAgentRepository implements AgentRepository {
  constructor(@Inject(TenantDatabase) private readonly db: TenantDatabase) {}

  async insert(agent: Agent): Promise<void> {
    await this.db.tx.insert(schema.agents).values({ ...agent });
  }

  async update(agent: Agent): Promise<void> {
    await this.db.tx
      .update(schema.agents)
      .set({
        name: agent.name,
        systemPrompt: agent.systemPrompt,
        model: agent.model,
        temperature: agent.temperature,
        enabledTools: agent.enabledTools,
        active: agent.active,
        updatedAt: agent.updatedAt,
      })
      .where(eq(schema.agents.id, agent.id));
  }

  async findById(id: string): Promise<Agent | null> {
    const [row] = await this.db.tx.select().from(schema.agents).where(eq(schema.agents.id, id));
    return row ? toAgent(row) : null;
  }

  async list(): Promise<Agent[]> {
    return (await this.db.tx.select().from(schema.agents).orderBy(asc(schema.agents.name), asc(schema.agents.id))).map(toAgent);
  }

  async delete(id: string): Promise<boolean> {
    const rows = await this.db.tx.delete(schema.agents).where(eq(schema.agents.id, id)).returning({ id: schema.agents.id });
    return rows.length > 0;
  }
}

@Injectable()
export class DrizzleChannelRepository implements ChannelRepository {
  constructor(@Inject(TenantDatabase) private readonly db: TenantDatabase) {}

  async insert(channel: Channel): Promise<void> {
    try {
      await this.db.tx.insert(schema.channels).values({ ...channel });
    } catch (error) {
      if (isUniqueViolation(error)) throw new ConflictError('a channel with this instance name already exists');
      if (isForeignKeyViolation(error)) throw new NotFoundError('Store or agent');
      throw error;
    }
  }

  async update(channel: Channel): Promise<void> {
    try {
      await this.db.tx
        .update(schema.channels)
        .set({
          name: channel.name,
          status: channel.status,
          phoneNumber: channel.phoneNumber,
          agentId: channel.agentId,
          instanceTokenCiphertext: channel.instanceTokenCiphertext,
          updatedAt: channel.updatedAt,
        })
        .where(eq(schema.channels.id, channel.id));
    } catch (error) {
      if (isForeignKeyViolation(error)) throw new NotFoundError('Agent', channel.agentId ?? undefined);
      throw error;
    }
  }

  async findById(id: string): Promise<Channel | null> {
    const [row] = await this.db.tx.select().from(schema.channels).where(eq(schema.channels.id, id));
    return row ? toChannel(row) : null;
  }

  // Same query; it is only visible across tenants when the caller runs in the system scope
  findForWebhook(id: string): Promise<Channel | null> {
    return this.findById(id);
  }

  async list(): Promise<Channel[]> {
    return (await this.db.tx.select().from(schema.channels).orderBy(asc(schema.channels.name), asc(schema.channels.id))).map(toChannel);
  }

  async delete(id: string): Promise<boolean> {
    const rows = await this.db.tx.delete(schema.channels).where(eq(schema.channels.id, id)).returning({ id: schema.channels.id });
    return rows.length > 0;
  }
}

@Injectable()
export class DrizzleConversationRepository implements ConversationRepository {
  constructor(@Inject(TenantDatabase) private readonly db: TenantDatabase) {}

  async upsertForContact(input: { tenantId: string; channelId: string; contactPhone: string; contactName: string | null; now: Date }): Promise<Conversation> {
    const [row] = await this.db.tx
      .insert(schema.conversations)
      .values({
        tenantId: input.tenantId,
        channelId: input.channelId,
        contactPhone: input.contactPhone,
        contactName: input.contactName,
        lastMessageAt: input.now,
        createdAt: input.now,
      })
      .onConflictDoUpdate({
        target: [schema.conversations.channelId, schema.conversations.contactPhone],
        set: {
          lastMessageAt: input.now,
          contactName: sql`coalesce(${input.contactName}::text, ${schema.conversations.contactName})`,
          // A customer writing again reopens a closed conversation
          status: sql`case when ${schema.conversations.status} = 'closed' then 'ai' else ${schema.conversations.status} end`,
        },
      })
      .returning();
    return toConversation(row!);
  }

  async findById(id: string): Promise<Conversation | null> {
    const [row] = await this.db.tx.select().from(schema.conversations).where(eq(schema.conversations.id, id));
    return row ? toConversation(row) : null;
  }

  async list({ status, limit, offset }: { status?: ConversationStatus; limit: number; offset: number }): Promise<Conversation[]> {
    const rows = await this.db.tx
      .select()
      .from(schema.conversations)
      .where(status ? eq(schema.conversations.status, status) : undefined)
      .orderBy(desc(schema.conversations.lastMessageAt), desc(schema.conversations.id))
      .limit(limit)
      .offset(offset);
    return rows.map(toConversation);
  }

  async count({ status }: { status?: ConversationStatus }): Promise<number> {
    const [row] = await this.db.tx
      .select({ total: count() })
      .from(schema.conversations)
      .where(status ? eq(schema.conversations.status, status) : undefined);
    return row?.total ?? 0;
  }

  async setStatus(id: string, status: ConversationStatus): Promise<void> {
    await this.db.tx.update(schema.conversations).set({ status }).where(eq(schema.conversations.id, id));
  }

  async insertMessage(message: ChatMessage): Promise<boolean> {
    const rows = await this.db.tx
      .insert(schema.messages)
      .values({ ...message })
      .onConflictDoNothing()
      .returning({ id: schema.messages.id });
    return rows.length > 0;
  }

  async listMessages(conversationId: string, limit: number): Promise<ChatMessage[]> {
    const rows = await this.db.tx
      .select()
      .from(schema.messages)
      .where(eq(schema.messages.conversationId, conversationId))
      .orderBy(desc(schema.messages.createdAt), desc(schema.messages.id))
      .limit(limit);
    return rows.reverse().map(toMessage);
  }

  async countAgentMessagesSince(conversationId: string, since: Date): Promise<number> {
    const [row] = await this.db.tx
      .select({ total: count() })
      .from(schema.messages)
      .where(and(eq(schema.messages.conversationId, conversationId), eq(schema.messages.sender, 'agent'), gte(schema.messages.createdAt, since)));
    return row?.total ?? 0;
  }

  async touch(id: string, now: Date): Promise<void> {
    await this.db.tx.update(schema.conversations).set({ lastMessageAt: now }).where(eq(schema.conversations.id, id));
  }
}

@Injectable()
export class DrizzleOrderRequestRepository implements OrderRequestRepository {
  constructor(@Inject(TenantDatabase) private readonly db: TenantDatabase) {}

  async insert(request: OrderRequest): Promise<void> {
    await this.db.tx.insert(schema.orderRequests).values({ ...request });
  }

  async findById(id: string, options: { forUpdate?: boolean } = {}): Promise<OrderRequest | null> {
    const query = this.db.tx.select().from(schema.orderRequests).where(eq(schema.orderRequests.id, id));
    const [row] = options.forUpdate ? await query.for('update') : await query;
    return row ? toOrderRequest(row) : null;
  }

  async list({ status, limit, offset }: { status?: OrderRequest['status']; limit: number; offset: number }): Promise<OrderRequest[]> {
    const rows = await this.db.tx
      .select()
      .from(schema.orderRequests)
      .where(status ? eq(schema.orderRequests.status, status) : undefined)
      .orderBy(desc(schema.orderRequests.createdAt), desc(schema.orderRequests.id))
      .limit(limit)
      .offset(offset);
    return rows.map(toOrderRequest);
  }

  async count({ status }: { status?: OrderRequest['status'] }): Promise<number> {
    const [row] = await this.db.tx
      .select({ total: count() })
      .from(schema.orderRequests)
      .where(status ? eq(schema.orderRequests.status, status) : undefined);
    return row?.total ?? 0;
  }

  async resolve(id: string, status: 'approved' | 'rejected', orderId: string | null, now: Date): Promise<void> {
    await this.db.tx.update(schema.orderRequests).set({ status, orderId, resolvedAt: now }).where(eq(schema.orderRequests.id, id));
  }
}
