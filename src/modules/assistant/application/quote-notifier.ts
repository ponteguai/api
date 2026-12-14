import type { BuyerWhatsapp } from '../../../shared/application/buyer-whatsapp.port';
import type { TenantTransactionRunner } from '../../../shared/application/tenant-transaction-runner.port';
import { BusinessRuleError } from '../../../shared/domain/errors';
import { renderQuoteWhatsapp } from '../../../shared/domain/whatsapp-templates';
import { toWhatsappNumber } from '../../../shared/domain/whatsapp-number';
import type { Payment } from '../../payments/domain/payment';
import type { StoreRepository } from '../../tenancy/application/ports';
import type { OrderSnapshot } from '../../orders/domain/order';
import type { OrderRequest } from '../domain/conversation';
import type { ConversationRepository } from './ports';

/** What happened to the message that carries the priced quote to the customer. */
export type QuoteNotice = 'sent' | 'no_channel' | 'failed' | 'skipped';

export interface QuoteNotifier {
  /** Never throws. */
  quoteReady(input: { tenantId: string; request: OrderRequest; order: OrderSnapshot }): Promise<QuoteNotice>;
}

type Log = (message: string, error?: unknown) => void;

const brl = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });
const money = (cents: number) => brl.format(cents / 100);

/**
 * After staff price a custom request and approve it, the customer who asked for it on WhatsApp gets the quote (items, total
 * and, when the store has a payment gateway, a payment link) from the store's channel, and the message is kept in the
 * conversation so the staff can see what the customer was told. A missing link is not a failure: the message then asks the
 * customer to reply so the payment can be arranged.
 */
export class WhatsappQuoteNotifier implements QuoteNotifier {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly stores: Pick<StoreRepository, 'findById'>,
    private readonly paymentLinks: { execute(tenantId: string, orderId: string): Promise<Pick<Payment, 'checkoutUrl'>> },
    private readonly whatsapp: BuyerWhatsapp,
    private readonly conversations: Pick<ConversationRepository, 'findById' | 'insertMessage' | 'touch'>,
    private readonly log: Log,
    private readonly clock: { newId: () => string; now: () => Date },
  ) {}

  async quoteReady(input: { tenantId: string; request: OrderRequest; order: OrderSnapshot }): Promise<QuoteNotice> {
    try {
      const phone = toWhatsappNumber(input.request.contactPhone);
      if (!phone) return 'skipped';
      const store = await this.runner.run(input.tenantId, () => this.stores.findById(input.order.storeId));
      if (!store) return 'skipped';

      let paymentUrl: string | null = null;
      try {
        paymentUrl = (await this.paymentLinks.execute(input.tenantId, input.order.id)).checkoutUrl;
      } catch (error) {
        // No gateway (or a free item): the quote still goes out. A provider outage is worth a log line
        if (!(error instanceof BusinessRuleError)) this.log('could not create the payment link of a quote', error);
      }

      const text = renderQuoteWhatsapp({
        storeName: store.name,
        buyerName: input.request.contactName,
        reference: input.order.id.slice(0, 8).toUpperCase(),
        lines: input.order.items.map((item) => ({ description: item.description, quantity: item.quantity, total: money(item.quantity * item.unitPriceCents) })),
        total: money(input.order.totalCents),
        paymentUrl,
        storeUrl: store.externalFrontendUrl,
        test: input.order.isTest,
      });
      const result = await this.whatsapp.send({ tenantId: input.tenantId, storeId: input.order.storeId, phone, text });
      if (result === 'sent') await this.remember(input.tenantId, input.request.conversationId, text);
      return result;
    } catch (error) {
      this.log('could not send a quote to the customer', error);
      return 'failed';
    }
  }

  /** Keeps what the customer was told in the conversation, when it still exists. */
  private async remember(tenantId: string, conversationId: string | null, text: string): Promise<void> {
    if (!conversationId) return;
    try {
      await this.runner.run(tenantId, async () => {
        const conversation = await this.conversations.findById(conversationId);
        if (!conversation) return;
        const now = this.clock.now();
        await this.conversations.insertMessage({
          id: this.clock.newId(),
          tenantId,
          conversationId,
          direction: 'out',
          sender: 'agent',
          body: text.slice(0, 3500),
          providerMessageId: null,
          createdAt: now,
        });
        await this.conversations.touch(conversationId, now);
      });
    } catch (error) {
      this.log('could not keep a quote in its conversation', error);
    }
  }
}
