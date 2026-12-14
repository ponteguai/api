import type { BuyerWhatsapp } from '../../../shared/application/buyer-whatsapp.port';
import type { StaffAlerts } from '../../../shared/application/staff-alerts.port';
import type { TenantTransactionRunner } from '../../../shared/application/tenant-transaction-runner.port';
import { toWhatsappNumber } from '../../../shared/domain/whatsapp-number';
import type { ChatMessage } from '../domain/conversation';
import type { ConversationRepository } from './ports';

export interface HandoffAlertInput {
  tenantId: string;
  storeId: string;
  conversationId: string;
  contactName: string | null;
  contactPhone: string;
  /** The staff number of the store that gets a WhatsApp message, when it has one. */
  handoffAlertPhone?: string | null;
  /** Why a person must take over. */
  reason: string;
  /** What the customer wants and what was done so far, written by the agent. */
  summary?: string | null;
}

export interface HandoffAlerterDeps {
  runner: TenantTransactionRunner;
  conversations: Pick<ConversationRepository, 'listMessages'>;
  /** E-mail to the store's owners and admins. */
  alerts?: StaffAlerts;
  /** WhatsApp to the store's staff number, from the store's own channel. */
  whatsapp?: BuyerWhatsapp;
  /** Dashboard base URL, for the link to the conversations. */
  appUrl?: string | null;
  log?: (message: string, error?: unknown) => void;
}

/** How many of the latest messages go into the alert, and how long each may be. */
export const HANDOFF_TRANSCRIPT_MESSAGES = 6;
const MAX_LINE = 160;

const oneLine = (value: string, max: number) => value.replace(/\s+/g, ' ').replace(/\p{Cc}/gu, '').trim().slice(0, max);
const who = (message: ChatMessage) => (message.sender === 'contact' ? 'Cliente' : message.sender === 'staff' ? 'Equipe' : 'Agente');

/**
 * Tells the staff that the agent passed a conversation to a person: by e-mail to the owners and admins and, when the store
 * set a staff number, by WhatsApp. Both carry the reason, the agent's own summary and the last messages, so whoever opens the
 * conversation knows what is going on. Never throws and never waits on the customer-facing flow.
 */
export class HandoffAlerter {
  constructor(private readonly deps: HandoffAlerterDeps) {}

  async notify(input: HandoffAlertInput): Promise<void> {
    try {
      const recent = await this.recentMessages(input);
      const customer = `${oneLine(input.contactName ?? 'Cliente', 60)} (+${input.contactPhone})`;
      const reason = oneLine(input.reason, 300);
      const summary = input.summary ? oneLine(input.summary, 600) : null;

      void this.deps.alerts?.notify(input.tenantId, {
        title: 'Atendimento humano necessário',
        lines: [
          `Cliente: ${customer}`,
          `Motivo: ${reason}`,
          ...(summary ? [`Resumo do agente: ${summary}`] : []),
          ...(recent.length > 0 ? ['Últimas mensagens:', ...recent.map((message) => `${who(message)}: ${oneLine(message.body, MAX_LINE)}`)] : []),
        ],
        actionPath: '/conversations',
        actionLabel: 'Abrir conversas',
      });

      const phone = input.handoffAlertPhone ? toWhatsappNumber(input.handoffAlertPhone) : null;
      if (phone && this.deps.whatsapp) {
        const link = this.deps.appUrl ? `${this.deps.appUrl}/conversations` : null;
        const text = [
          '🔔 *Atendimento humano necessário*',
          `Cliente: ${customer}`,
          `Motivo: ${reason}`,
          summary ? `Resumo: ${summary}` : null,
          link ? `Abra a conversa: ${link}` : null,
        ]
          .filter((line): line is string => Boolean(line))
          .join('\n');
        const result = await this.deps.whatsapp.send({ tenantId: input.tenantId, storeId: input.storeId, phone, text });
        if (result !== 'sent') this.deps.log?.(`handoff WhatsApp alert not sent (${result})`);
      }
    } catch (error) {
      this.deps.log?.('handoff alert failed', error);
    }
  }

  private async recentMessages(input: HandoffAlertInput): Promise<ChatMessage[]> {
    try {
      return await this.deps.runner.run(input.tenantId, () => this.deps.conversations.listMessages(input.conversationId, HANDOFF_TRANSCRIPT_MESSAGES));
    } catch (error) {
      this.deps.log?.('could not read the messages for a handoff alert', error);
      return [];
    }
  }
}
