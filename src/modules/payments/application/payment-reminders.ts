import type { TenantTransactionRunner } from '../../../shared/application/tenant-transaction-runner.port';
import { NO_BUYER_WHATSAPP, type BuyerWhatsapp } from '../../../shared/application/buyer-whatsapp.port';
import { formatBrl } from '../../../shared/domain/money';
import { renderPaymentReminderWhatsapp } from '../../../shared/domain/payment-reminder-template';
import { toWhatsappNumber } from '../../../shared/domain/whatsapp-number';
import type { LedgerOutcome, NotificationLedger } from '../../orders/application/shipment-notifications';

type Log = (message: string) => void;

const HOUR_MS = 60 * 60_000;
/** The first reminder is due this long after the order was placed, the second one this long after. */
export const FIRST_PAYMENT_REMINDER_AFTER_MS = 2 * HOUR_MS;
export const SECOND_PAYMENT_REMINDER_AFTER_MS = 24 * HOUR_MS;
/** Orders older than this are never reminded about. */
export const PAYMENT_REMINDER_MAX_ORDER_AGE_MS = 72 * HOUR_MS;
/** Two reminders for the same order are never closer than this, whatever delayed the first one. */
export const PAYMENT_REMINDER_MIN_GAP_MS = 6 * HOUR_MS;
/** A backlog (an outage, a store that just turned the setting on) never sends more than this per run and process. */
export const PAYMENT_REMINDERS_PER_RUN = 20;
/** Most orders looked at per run, newest first. */
export const PAYMENT_REMINDER_SCAN_LIMIT = 500;

export const PAYMENT_REMINDER_KIND = 'payment_reminder_whatsapp' as const;
export type PaymentReminderEvent = 'reminder_1' | 'reminder_2';

/** An unpaid order of a store that reminds its buyers, found across tenants. */
export interface PaymentReminderCandidate {
  tenantId: string;
  orderId: string;
  createdAt: Date;
}

/** What the reminder needs, read in the tenant's scope. */
export interface PaymentReminderContext {
  storeId: string;
  storeName: string;
  /** Short reference shown to the buyer. */
  reference: string;
  buyerName: string | null;
  buyerPhone: string | null;
  buyerErased: boolean;
  totalCents: number;
  isTest: boolean;
  orderStatus: string;
  /** The store reminds its buyers about unpaid orders (the switch may have been turned off since the order was found). */
  notify: boolean;
  /** The payment link of the order's latest payment, when it has one. */
  checkoutUrl: string | null;
  linkExpiresAt: Date | null;
  /** The reminders already recorded for the order, with their outcome and when they were claimed. */
  recorded: Partial<Record<PaymentReminderEvent, { outcome: string; at: Date }>>;
}

export interface PaymentReminderReader {
  /** Cross-tenant (system scope): unpaid, non-test orders created in the window, of tenants whose store has the reminders on. */
  findCandidates(window: { createdAfter: Date; createdBefore: Date; limit: number }): Promise<PaymentReminderCandidate[]>;
  find(orderId: string): Promise<PaymentReminderContext | null>;
}

export const PAYMENT_REMINDER_READER = Symbol('PaymentReminderReader');

export interface PaymentReminderReport {
  scanned: number;
  sent: number;
  failed: number;
  skipped: number;
}

/**
 * Which reminder an order is due for, if any. Only the latest due reminder is ever sent: an order that was never reminded
 * and is already a day old gets the second (short) one, not two messages in a row. The second one waits for the first
 * to be at least `PAYMENT_REMINDER_MIN_GAP_MS` old, and is dropped when the first found the link expired.
 */
export function dueReminder(ageMs: number, recorded: PaymentReminderContext['recorded'], nowMs: number): PaymentReminderEvent | null {
  if (ageMs < FIRST_PAYMENT_REMINDER_AFTER_MS || ageMs > PAYMENT_REMINDER_MAX_ORDER_AGE_MS) return null;
  if (ageMs < SECOND_PAYMENT_REMINDER_AFTER_MS) return recorded.reminder_1 ? null : 'reminder_1';
  if (recorded.reminder_2) return null;
  const first = recorded.reminder_1;
  if (first && (first.outcome === 'skipped_expired' || first.outcome === 'skipped_paid')) return null;
  if (first && nowMs - first.at.getTime() < PAYMENT_REMINDER_MIN_GAP_MS) return null;
  return 'reminder_2';
}

/**
 * Reminds buyers on WhatsApp about orders still waiting for their payment, once per (order, reminder): the ledger entry
 * (`kind = payment_reminder_whatsapp`, subject = the order, event = `reminder_1` / `reminder_2`) is claimed in the same
 * transaction that reads the order, so a second instance cannot send it again. Stores with the switch off leave no
 * trace. A claimed reminder that is skipped (paid, link expired, no phone, no channel) is never retried. `runOnce` never throws.
 */
export class RemindUnpaidOrders {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly reader: PaymentReminderReader,
    private readonly ledger: NotificationLedger,
    private readonly whatsapp: BuyerWhatsapp = NO_BUYER_WHATSAPP,
    private readonly log: Log = () => undefined,
    private readonly clock: () => Date = () => new Date(),
    private readonly perRun: number = PAYMENT_REMINDERS_PER_RUN,
  ) {}

  async runOnce(): Promise<PaymentReminderReport> {
    const report: PaymentReminderReport = { scanned: 0, sent: 0, failed: 0, skipped: 0 };
    const now = this.clock();
    let candidates: PaymentReminderCandidate[];
    try {
      candidates = await this.runner.runAsSystem(() =>
        this.reader.findCandidates({
          createdAfter: new Date(now.getTime() - PAYMENT_REMINDER_MAX_ORDER_AGE_MS),
          createdBefore: new Date(now.getTime() - FIRST_PAYMENT_REMINDER_AFTER_MS),
          limit: PAYMENT_REMINDER_SCAN_LIMIT,
        }),
      );
    } catch (error) {
      this.log(`payment reminders: could not list the unpaid orders: ${error instanceof Error ? error.name : 'unknown error'}`);
      return report;
    }

    for (const candidate of candidates) {
      if (report.sent + report.failed >= this.perRun) break;
      report.scanned += 1;
      try {
        const outcome = await this.remind(candidate, now);
        if (outcome === 'sent') report.sent += 1;
        else if (outcome === 'failed') report.failed += 1;
        else if (outcome === 'skipped') report.skipped += 1;
      } catch (error) {
        // Never the buyer's data: the message of a database or channel error may carry it
        this.log(`payment reminder failed: ${error instanceof Error ? error.name : 'unknown error'}`);
      }
    }
    return report;
  }

  private async remind(candidate: PaymentReminderCandidate, now: Date): Promise<'sent' | 'failed' | 'skipped' | 'none'> {
    const { tenantId, orderId } = candidate;

    const prepared = await this.runner.run(tenantId, async () => {
      const found = await this.reader.find(orderId);
      // Nothing to remind about, or the owner's choice: no ledger entry
      if (!found || !found.notify || found.isTest || found.buyerErased || !found.checkoutUrl) return null;
      const event = dueReminder(now.getTime() - candidate.createdAt.getTime(), found.recorded, now.getTime());
      if (!event) return null;
      const text = renderPaymentReminderWhatsapp({
        reminder: event === 'reminder_1' ? 1 : 2,
        storeName: found.storeName,
        reference: found.reference,
        buyerName: found.buyerName,
        total: formatBrl(found.totalCents),
        paymentUrl: found.checkoutUrl,
      });
      if (!text) return null;

      const subject = { subjectId: orderId, event, kind: PAYMENT_REMINDER_KIND };
      if (!(await this.ledger.claim({ tenantId, ...subject }))) return null;
      const skip = async (outcome: LedgerOutcome) => {
        await this.ledger.settle(subject, outcome);
        return 'skipped' as const;
      };
      if (found.orderStatus !== 'pending_payment') return skip('skipped_paid');
      if (found.linkExpiresAt && found.linkExpiresAt.getTime() <= now.getTime()) return skip('skipped_expired');
      const phone = toWhatsappNumber(found.buyerPhone);
      if (!phone) return skip('skipped_no_phone');
      return { subject, storeId: found.storeId, phone, text };
    });
    if (!prepared) return 'none';
    if (prepared === 'skipped') return 'skipped';

    const result = await this.whatsapp.send({ tenantId, storeId: prepared.storeId, phone: prepared.phone, text: prepared.text });
    await this.runner.run(tenantId, () => this.ledger.settle(prepared.subject, result === 'sent' ? 'sent' : result === 'no_channel' ? 'skipped_no_channel' : 'failed'));
    return result === 'sent' ? 'sent' : result === 'no_channel' ? 'skipped' : 'failed';
  }
}
