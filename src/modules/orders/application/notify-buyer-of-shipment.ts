import type { EmailSender } from '../../../shared/application/email-sender.port';
import type { TenantTransactionRunner } from '../../../shared/application/tenant-transaction-runner.port';
import { renderShipmentUpdate } from '../../../shared/domain/email-templates';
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
  ) {}

  shipmentStatusChanged(change: ShipmentChange): void {
    if (change.shipment.status === change.previousStatus) return;
    this.process(change).catch((error: unknown) => {
      this.log(`shipment notification failed: ${scrub(error instanceof Error ? error.message : String(error))}`);
    });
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
