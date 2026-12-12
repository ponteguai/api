import { NO_BUYER_WHATSAPP, type BuyerWhatsapp } from '../../../shared/application/buyer-whatsapp.port';
import type { EmailSender } from '../../../shared/application/email-sender.port';
import type { TenantTransactionRunner } from '../../../shared/application/tenant-transaction-runner.port';
import { renderRefundSucceeded } from '../../../shared/domain/email-templates';
import { formatBrl } from '../../../shared/domain/money';
import { toWhatsappNumber } from '../../../shared/domain/whatsapp-number';
import { renderRefundWhatsapp } from '../../../shared/domain/whatsapp-templates';
import type { NotificationLedger } from '../../orders/application/shipment-notifications';
import type { RefundNotice, RefundNotificationReader, RefundNotifier } from './ports';

type Log = (message: string) => void;

const EVENT = 'refund_succeeded';
/** E-mail addresses never go to the logs, not even inside provider error messages. */
const scrub = (text: string) => text.replace(/[^\s<>"',;]+@[^\s<>"',;]+/g, '[email]').slice(0, 200);

/**
 * Tells the buyer a refund went through, once per refund: the ledger entry (`kind = refund`, subject = the refund id) is
 * claimed in the same transaction that reads the order's context, so a retried request, a webhook replay or a second
 * instance cannot send it twice. Opt-out stores (`notifyBuyersOnRefund`) and orders without a buyer e-mail are recorded as skipped.
 */
export class NotifyBuyerOfRefund implements RefundNotifier {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly reader: RefundNotificationReader,
    private readonly ledger: NotificationLedger,
    private readonly sender: EmailSender,
    private readonly log: Log,
    private readonly whatsapp: BuyerWhatsapp = NO_BUYER_WHATSAPP,
  ) {}

  refundSucceeded(notice: RefundNotice): void {
    this.process(notice).catch((error: unknown) => {
      this.log(`refund notification failed: ${scrub(error instanceof Error ? error.message : String(error))}`);
    });
    this.processWhatsapp(notice).catch((error: unknown) => {
      this.log(`refund WhatsApp notification failed: ${scrub(error instanceof Error ? error.message : String(error))}`);
    });
  }

  /** Exposed for tests: resolves when the WhatsApp message has been handled. Recorded once per refund, apart from the e-mail. */
  async processWhatsapp({ tenantId, orderId, refund }: RefundNotice): Promise<void> {
    if (refund.status !== 'succeeded') return;
    const subject = { subjectId: refund.id, event: EVENT, kind: 'refund_whatsapp' as const };

    const prepared = await this.runner.run(tenantId, async () => {
      const found = await this.reader.find(orderId);
      // Off stores leave no trace: the switch is opt-in
      if (!found?.notifyWhatsapp) return null;
      if (!(await this.ledger.claim({ tenantId, ...subject }))) return null;
      const phone = toWhatsappNumber(found.buyerPhone);
      if (!phone) {
        await this.ledger.settle(subject, 'skipped_no_phone');
        return null;
      }
      return { found, phone };
    });
    if (!prepared) return;

    const { found, phone } = prepared;
    const text = renderRefundWhatsapp({
      storeName: found.storeName,
      reference: found.reference,
      buyerName: found.buyerName,
      amount: formatBrl(refund.amountCents),
      full: found.refundedCents >= found.totalCents,
      storeUrl: found.storeUrl,
      test: found.isTest,
    });
    const result = await this.whatsapp.send({ tenantId, storeId: found.storeId, phone, text });
    await this.runner.run(tenantId, () => this.ledger.settle(subject, result === 'sent' ? 'sent' : result === 'no_channel' ? 'skipped_no_channel' : 'failed'));
  }

  /** Exposed for tests: resolves when the notification has been handled. */
  async process({ tenantId, orderId, refund }: RefundNotice): Promise<void> {
    if (refund.status !== 'succeeded') return;
    const subject = { subjectId: refund.id, event: EVENT, kind: 'refund' as const };

    const context = await this.runner.run(tenantId, async () => {
      const found = await this.reader.find(orderId);
      if (!found) return null;
      if (!(await this.ledger.claim({ tenantId, ...subject }))) return null;
      if (!found.notifyBuyers) {
        await this.ledger.settle(subject, 'skipped_opt_out');
        return null;
      }
      if (!found.buyerEmail) {
        await this.ledger.settle(subject, 'skipped_no_email');
        return null;
      }
      return found;
    });
    if (!context?.buyerEmail) return;

    let outcome: 'sent' | 'failed' = 'failed';
    try {
      const email = renderRefundSucceeded({
        storeName: context.storeName,
        reference: context.reference,
        buyerName: context.buyerName,
        amount: formatBrl(refund.amountCents),
        full: context.refundedCents >= context.totalCents,
        contactEmail: context.storeContactEmail,
        storeUrl: context.storeUrl,
        test: context.isTest,
      });
      const result = await this.sender.send({
        to: context.buyerEmail,
        ...email,
        fromName: context.storeName,
        ...(context.storeContactEmail ? { replyTo: context.storeContactEmail } : {}),
      });
      if (result.success) outcome = 'sent';
      else this.log(`refund e-mail not delivered: ${scrub(result.error ?? 'unknown error')}`);
    } catch (error) {
      this.log(`refund e-mail failed: ${scrub(error instanceof Error ? error.message : String(error))}`);
    }
    await this.runner.run(tenantId, () => this.ledger.settle(subject, outcome));
  }
}
