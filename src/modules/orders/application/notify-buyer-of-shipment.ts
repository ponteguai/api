import { NO_BUYER_WHATSAPP, type BuyerWhatsapp } from '../../../shared/application/buyer-whatsapp.port';
import type { EmailSender } from '../../../shared/application/email-sender.port';
import type { TenantTransactionRunner } from '../../../shared/application/tenant-transaction-runner.port';
import { renderShipmentUpdate } from '../../../shared/domain/email-templates';
import { toWhatsappNumber } from '../../../shared/domain/whatsapp-number';
import { renderShipmentWhatsapp } from '../../../shared/domain/whatsapp-templates';
import { eventForShipmentStatus, formatCalendarDate } from '../domain/shipment-events';
import type { NotificationLedger, ShipmentChange, ShipmentNotificationContext, ShipmentNotificationReader, ShipmentNotifier } from './shipment-notifications';

type Log = (message: string) => void;

/** E-mail addresses never go to the logs, not even inside provider error messages. */
const scrub = (text: string) => text.replace(/[^\s<>"',;]+@[^\s<>"',;]+/g, '[email]').slice(0, 200);

/**
 * Sends the buyer an e-mail when a shipment is shipped, delivered or has a problem, once per (shipment, event):
 * the ledger entry is claimed in the same transaction that reads the order's context, so a retried request or a
 * second instance cannot send it again. Opt-out stores and orders without a buyer e-mail are recorded as skipped.
 * Sending uses the same sender identity as the order confirmation: the store's name, replies to the store's contact.
 */
export class NotifyBuyerOfShipment implements ShipmentNotifier {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly reader: ShipmentNotificationReader,
    private readonly ledger: NotificationLedger,
    private readonly sender: EmailSender,
    private readonly log: Log,
    private readonly whatsapp: BuyerWhatsapp = NO_BUYER_WHATSAPP,
  ) {}

  shipmentStatusChanged(change: ShipmentChange): void {
    if (change.shipment.status === change.previousStatus) return;
    this.process(change).catch((error: unknown) => {
      this.log(`shipment notification failed: ${scrub(error instanceof Error ? error.message : String(error))}`);
    });
    this.processWhatsapp(change).catch((error: unknown) => {
      this.log(`shipment WhatsApp notification failed: ${scrub(error instanceof Error ? error.message : String(error))}`);
    });
  }

  /** Exposed for tests: resolves when the WhatsApp message has been handled. Recorded once per (shipment, event), apart from the e-mail. */
  async processWhatsapp(change: ShipmentChange): Promise<void> {
    const event = eventForShipmentStatus(change.shipment.status);
    if (!event) return;
    const { shipment, tenantId } = change;
    const subject = { subjectId: shipment.id, event, kind: 'shipment_status_whatsapp' as const };

    const prepared = await this.runner.run(tenantId, async () => {
      const found = await this.reader.find(change.orderId);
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
    const text = renderShipmentWhatsapp({
      event,
      storeName: found.storeName,
      reference: found.reference,
      buyerName: found.buyerName,
      carrier: shipment.carrier,
      trackingCode: shipment.trackingCode,
      trackingUrl: shipment.trackingUrl,
      estimatedDelivery: formatCalendarDate(shipment.estimatedDeliveryDate),
      storeUrl: found.storeUrl,
      test: found.isTest,
    });
    const result = await this.whatsapp.send({ tenantId, storeId: found.storeId, phone, text });
    await this.runner.run(tenantId, () => this.ledger.settle(subject, result === 'sent' ? 'sent' : result === 'no_channel' ? 'skipped_no_channel' : 'failed'));
  }

  /** Exposed for tests: resolves when the notification has been handled. */
  async process(change: ShipmentChange): Promise<void> {
    const event = eventForShipmentStatus(change.shipment.status);
    if (!event) return;
    const { shipment } = change;
    const subject = { subjectId: shipment.id, event };

    const context = await this.runner.run(change.tenantId, async (): Promise<ShipmentNotificationContext | null> => {
      const found = await this.reader.find(change.orderId);
      if (!found) return null;
      if (!(await this.ledger.claim({ tenantId: change.tenantId, ...subject }))) return null;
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
      const email = renderShipmentUpdate({
        event,
        storeName: context.storeName,
        reference: context.reference,
        buyerName: context.buyerName,
        items: change.items,
        carrier: shipment.carrier,
        trackingCode: shipment.trackingCode,
        trackingUrl: shipment.trackingUrl,
        estimatedDelivery: formatCalendarDate(shipment.estimatedDeliveryDate),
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
      else this.log(`shipment e-mail (${event}) not delivered: ${scrub(result.error ?? 'unknown error')}`);
    } catch (error) {
      this.log(`shipment e-mail (${event}) failed: ${scrub(error instanceof Error ? error.message : String(error))}`);
    }
    await this.runner.run(change.tenantId, () => this.ledger.settle(subject, outcome));
  }
}
