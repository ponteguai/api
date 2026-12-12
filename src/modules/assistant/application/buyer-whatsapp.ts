import type { BuyerWhatsapp, BuyerWhatsappResult } from '../../../shared/application/buyer-whatsapp.port';
import type { TenantTransactionRunner } from '../../../shared/application/tenant-transaction-runner.port';
import type { Channel } from '../domain/conversation';
import type { InstanceTokens } from './instance-tokens';
import type { ChannelRepository, MessagingGateway } from './ports';

type Log = (message: string, error?: unknown) => void;

/**
 * The channel a store notifies its buyers from: a connected one, preferring a plain WhatsApp number over the official
 * Cloud API (which only allows free text inside the customer's 24 hour window), oldest first.
 */
export function pickNotificationChannel(channels: readonly Channel[], storeId: string): Channel | null {
  return (
    channels
      .filter((channel) => channel.storeId === storeId && channel.status === 'connected')
      .sort((a, b) => Number(a.integration === 'cloud') - Number(b.integration === 'cloud') || a.createdAt.getTime() - b.createdAt.getTime())[0] ?? null
  );
}

/** Sends buyer notifications through the store's connected WhatsApp channel. The message is not stored as a conversation message. */
export class ChannelBuyerWhatsapp implements BuyerWhatsapp {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly channels: ChannelRepository,
    private readonly gateway: MessagingGateway,
    private readonly tokens: InstanceTokens,
    private readonly log: Log,
  ) {}

  async send(input: { tenantId: string; storeId: string; phone: string; text: string }): Promise<BuyerWhatsappResult> {
    try {
      const channel = await this.runner.run(input.tenantId, async () => pickNotificationChannel(await this.channels.list(), input.storeId));
      if (!channel) return 'no_channel';
      await this.gateway.sendText(channel.instanceName, input.phone, input.text, await this.tokens.open(channel));
      return 'sent';
    } catch (error) {
      // Never the number or the text
      this.log('buyer WhatsApp notification failed', error);
      return 'failed';
    }
  }
}
