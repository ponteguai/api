import { timingSafeEqual } from 'node:crypto';
import { randomUUID } from 'node:crypto';
import type { TenantTransactionRunner } from '../../../shared/application/tenant-transaction-runner.port';
import { UnauthenticatedError } from '../../../shared/domain/errors';
import { isUuid } from '../../../shared/domain/validation';
import { parseEvolutionEvent } from '../domain/evolution-events';
import { agentMayReply, type Channel, type ChatMessage } from '../domain/conversation';
import type { StaffAlerts } from '../../../shared/application/staff-alerts.port';
import type { AgentRepository, AiJobQueue, ChannelRepository, ConversationRepository } from './ports';
import { hashWebhookSecret } from './management-use-cases';

/** Stored in place of media the agent cannot read; the agent answers it with a fixed message. */
export const MEDIA_PLACEHOLDER = '[mídia não suportada]';

interface Clock {
  newId: () => string;
  now: () => Date;
}

const defaultClock: Clock = { newId: randomUUID, now: () => new Date() };

export interface WebhookOutcome {
  handled: boolean;
  reason?: string;
}

const safeEqual = (a: string, b: string) => {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
};

/**
 * Receives Evolution API deliveries for one channel. The channel id is in the URL and the per-channel secret in the
 * `Authorization` header (set by us when creating the instance). Replies are produced asynchronously.
 */
export class HandleEvolutionWebhook {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly channels: ChannelRepository,
    private readonly agents: AgentRepository,
    private readonly conversations: ConversationRepository,
    private readonly queue: AiJobQueue,
    private readonly clock: Clock = defaultClock,
    private readonly alerts?: StaffAlerts,
  ) {}

  async execute(input: { channelId: string; secret: string; payload: unknown }): Promise<WebhookOutcome> {
    const unauthorized = () => new UnauthenticatedError('Invalid webhook credentials');
    if (!isUuid(input.channelId)) throw unauthorized();

    const channel = await this.runner.runAsSystem(() => this.channels.findForWebhook(input.channelId));
    if (!channel || !safeEqual(channel.webhookSecretHash, hashWebhookSecret(input.secret))) throw unauthorized();

    const event = parseEvolutionEvent(input.payload);
    if (event.kind === 'ignored') return { handled: false, reason: 'ignored_event' };

    if (event.kind === 'connection') {
      const status = event.state === 'open' ? 'connected' : event.state === 'connecting' ? 'connecting' : 'disconnected';
      await this.runner.run(channel.tenantId, () => this.channels.update({ ...channel, status, updatedAt: this.clock.now() }));
      // Only a number that was working and dropped is news: the pairing steps of a new channel are not
      if (status === 'disconnected' && channel.status === 'connected') this.alertDisconnected(channel);
      return { handled: true };
    }

    const now = this.clock.now();
    const stored = await this.runner.run(channel.tenantId, async () => {
      const conversation = await this.conversations.upsertForContact({
        tenantId: channel.tenantId,
        channelId: channel.id,
        contactPhone: event.contactPhone,
        contactName: event.contactName,
        now,
      });
      const message: ChatMessage = {
        id: this.clock.newId(),
        tenantId: channel.tenantId,
        conversationId: conversation.id,
        direction: 'in',
        sender: 'contact',
        body: event.text ?? MEDIA_PLACEHOLDER,
        providerMessageId: event.providerMessageId,
        createdAt: now,
      };
      // The provider redelivers events; a stored provider id means this one was already handled
      if (!(await this.conversations.insertMessage(message))) return null;

      const agent = channel.agentId ? await this.agents.findById(channel.agentId) : null;
      const answer = agentMayReply(conversation, agent);
      // Same transaction as the message: the turn is queued exactly when the message is stored, so no restart can lose it
      if (answer) await this.queue.enqueue(channel.tenantId, conversation.id);
      return { conversationId: conversation.id, answer };
    });

    if (!stored) return { handled: false, reason: 'duplicate' };
    return { handled: true };
  }

  // Fire and forget: the webhook answer never waits for the e-mail
  private alertDisconnected(channel: Pick<Channel, 'tenantId' | 'name' | 'phoneNumber'>): void {
    void this.alerts?.notify(channel.tenantId, {
      title: `WhatsApp desconectado: ${channel.name}`,
      lines: [
        `O canal "${channel.name}"${channel.phoneNumber ? ` (+${channel.phoneNumber})` : ''} perdeu a conexão com o WhatsApp.`,
        'Enquanto estiver desconectado, o agente não recebe nem responde mensagens, e os avisos aos compradores por WhatsApp não saem.',
        'Abra Canais e leia o QR code de novo para reconectar.',
      ],
      actionPath: '/channels',
      actionLabel: 'Abrir canais',
    });
  }
}
