import { type BuyerWhatsapp } from '../../../shared/application/buyer-whatsapp.port';
import type { EmailSender } from '../../../shared/application/email-sender.port';
import type { TenantTransactionRunner } from '../../../shared/application/tenant-transaction-runner.port';
import { renderReviewRequest } from '../../../shared/domain/email-templates';
import { renderReviewRequestWhatsapp } from '../../../shared/domain/review-request-template';
import { toWhatsappNumber } from '../../../shared/domain/whatsapp-number';
import type { LedgerKind, LedgerOutcome, NotificationLedger } from '../../orders/application/shipment-notifications';
import { reviewCodeFor } from '../domain/order-review';

type Log = (message: string) => void;

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
/** The request goes out this long after the order was delivered, so the buyer has had the products in hand. */
export const REVIEW_REQUEST_AFTER_MS = DAY_MS;
/** A buyer who has not answered gets one reminder, this long after the delivery... */
export const REVIEW_REMINDER_AFTER_MS = 4 * DAY_MS;
/** ...and never sooner than this after the request. */
export const REVIEW_REMINDER_MIN_GAP_MS = 2 * DAY_MS;
/** Orders delivered longer ago than this are never asked. */
export const REVIEW_MAX_AGE_MS = 14 * DAY_MS;
/** A backlog (an outage, a store that just turned the setting on) never sends more than this per run and process. */
export const REVIEW_REQUESTS_PER_RUN = 20;
/** Most orders looked at per run, most recently delivered first. */
export const REVIEW_SCAN_LIMIT = 500;

export type ReviewEvent = 'review_request' | 'review_reminder';
export type ReviewChannel = 'email' | 'whatsapp';

const KIND: Record<ReviewChannel, LedgerKind> = { email: 'review_request', whatsapp: 'review_request_whatsapp' };

/** A delivered, non-test order whose store asks for reviews, found across tenants. */
export interface ReviewRequestCandidate {
  tenantId: string;
  orderId: string;
  deliveredAt: Date;
}

type Recorded = Partial<Record<ReviewEvent, { outcome: string; at: Date }>>;

/** What the messages need, read in the tenant's scope. */
export interface ReviewRequestContext {
  storeId: string;
  storeName: string;
  storeContactEmail: string | null;
  /** Where the store lives for the buyer (its own frontend, its custom domain, or the platform address); null when it has none. */
  storeBaseUrl: string | null;
  reference: string;
  buyerName: string | null;
  buyerEmail: string | null;
  buyerPhone: string | null;
  buyerErased: boolean;
  isTest: boolean;
  orderStatus: string;
  /** The buyer already rated the order. */
  reviewed: boolean;
  /** The switches of the store (they may have been turned off since the order was found). */
  emailOn: boolean;
  whatsappOn: boolean;
  /** The messages already recorded for the order on each channel, with their outcome and when they were claimed. */
  recorded: Record<ReviewChannel, Recorded>;
}

export interface ReviewRequestReader {
  /** Cross-tenant (system scope): delivered, non-test orders in the window, of tenants whose store asks for reviews, not rated yet. */
  findCandidates(window: { deliveredAfter: Date; deliveredBefore: Date; limit: number }): Promise<ReviewRequestCandidate[]>;
  find(orderId: string): Promise<ReviewRequestContext | null>;
}

export const REVIEW_REQUEST_READER = Symbol('ReviewRequestReader');

export interface ReviewRequestReport {
  scanned: number;
  sent: number;
  failed: number;
  skipped: number;
}

/**
 * Which message an order is due for on a channel, if any. Only the latest due message is ever sent: an order never asked
 * that is already four days old gets the request, not two messages in a row. The reminder waits for the request to be at
 * least `REVIEW_REMINDER_MIN_GAP_MS` old and is dropped when the request was not delivered (no address, no phone, no channel).
 */
export function dueReviewEvent(ageMs: number, recorded: Recorded, nowMs: number): ReviewEvent | null {
  if (ageMs < REVIEW_REQUEST_AFTER_MS || ageMs > REVIEW_MAX_AGE_MS) return null;
  const request = recorded.review_request;
  if (!request) return 'review_request';
  if (recorded.review_reminder) return null;
  if (ageMs < REVIEW_REMINDER_AFTER_MS) return null;
  if (request.outcome !== 'sent' || nowMs - request.at.getTime() < REVIEW_REMINDER_MIN_GAP_MS) return null;
  return 'review_reminder';
}

/** E-mail addresses never go to the logs, not even inside provider error messages. */
const scrub = (text: string) => text.replace(/[^\s<>"',;]+@[^\s<>"',;]+/g, '[email]').slice(0, 200);

interface Prepared {
  channel: ReviewChannel;
  subject: { subjectId: string; event: ReviewEvent; kind: LedgerKind };
  storeId: string;
  storeName: string;
  contactEmail: string | null;
  buyerName: string | null;
  reference: string;
  reviewUrl: string;
  reminder: boolean;
  isTest: boolean;
  to: string;
}

/**
 * Asks buyers to rate their order after it was delivered, by e-mail and by WhatsApp (each opt-in per store), once per
 * (order, message, channel): the ledger entry is claimed in the same transaction that reads the order, so a second
 * instance cannot send it again. Stores with a switch off leave no trace on that channel. A claimed message that is
 * skipped (already rated, no address, no phone, no channel) is never retried. `runOnce` never throws.
 */
export class RequestOrderReviews {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly reader: ReviewRequestReader,
    private readonly ledger: NotificationLedger,
    private readonly sender: EmailSender | null,
    private readonly whatsapp: BuyerWhatsapp,
    private readonly codeKey: Buffer,
    private readonly log: Log = () => undefined,
    private readonly clock: () => Date = () => new Date(),
    private readonly perRun: number = REVIEW_REQUESTS_PER_RUN,
  ) {}

  async runOnce(): Promise<ReviewRequestReport> {
    const report: ReviewRequestReport = { scanned: 0, sent: 0, failed: 0, skipped: 0 };
    const now = this.clock();
    let candidates: ReviewRequestCandidate[];
    try {
      candidates = await this.runner.runAsSystem(() =>
        this.reader.findCandidates({
          deliveredAfter: new Date(now.getTime() - REVIEW_MAX_AGE_MS),
          deliveredBefore: new Date(now.getTime() - REVIEW_REQUEST_AFTER_MS),
          limit: REVIEW_SCAN_LIMIT,
        }),
      );
    } catch (error) {
      this.log(`review requests: could not list the delivered orders: ${error instanceof Error ? error.name : 'unknown error'}`);
      return report;
    }

    for (const candidate of candidates) {
      if (report.sent + report.failed >= this.perRun) break;
      report.scanned += 1;
      try {
        const outcomes = await this.process(candidate, now);
        for (const outcome of outcomes) report[outcome] += 1;
      } catch (error) {
        // Never the buyer's data: the message of a database or channel error may carry it
        this.log(`review request failed: ${error instanceof Error ? error.name : 'unknown error'}`);
      }
    }
    return report;
  }

  private async process(candidate: ReviewRequestCandidate, now: Date): Promise<('sent' | 'failed' | 'skipped')[]> {
    const { tenantId, orderId } = candidate;
    const skipped: 'skipped'[] = [];

    const prepared = await this.runner.run(tenantId, async (): Promise<Prepared[]> => {
      const found = await this.reader.find(orderId);
      // Nothing to ask about, or the owner's choice: no ledger entry
      if (!found || found.isTest || found.buyerErased || found.reviewed || found.orderStatus === 'cancelled') return [];
      const ageMs = now.getTime() - candidate.deliveredAt.getTime();
      const ready: Prepared[] = [];

      for (const channel of ['email', 'whatsapp'] as const) {
        if (channel === 'email' ? !found.emailOn || !this.sender : !found.whatsappOn) continue;
        const event = dueReviewEvent(ageMs, found.recorded[channel], now.getTime());
        if (!event) continue;
        const subject = { subjectId: orderId, event, kind: KIND[channel] };
        if (!(await this.ledger.claim({ tenantId, ...subject }))) continue;
        const skip = async (outcome: LedgerOutcome) => {
          await this.ledger.settle(subject, outcome);
          skipped.push('skipped');
        };
        const to = channel === 'email' ? found.buyerEmail : toWhatsappNumber(found.buyerPhone);
        if (!found.storeBaseUrl) {
          await skip('skipped_no_link');
          continue;
        }
        if (!to) {
          await skip(channel === 'email' ? 'skipped_no_email' : 'skipped_no_phone');
          continue;
        }
        ready.push({
          channel,
          subject,
          storeId: found.storeId,
          storeName: found.storeName,
          contactEmail: found.storeContactEmail,
          buyerName: found.buyerName,
          reference: found.reference,
          reviewUrl: `${found.storeBaseUrl.replace(/\/+$/, '')}/avaliar/${reviewCodeFor(orderId, this.codeKey)}`,
          reminder: event === 'review_reminder',
          isTest: found.isTest,
          to,
        });
      }
      return ready;
    });

    const outcomes: ('sent' | 'failed' | 'skipped')[] = [...skipped];
    for (const message of prepared) outcomes.push(message.channel === 'email' ? await this.sendEmail(tenantId, message) : await this.sendWhatsapp(tenantId, message));
    return outcomes;
  }

  private async sendEmail(tenantId: string, message: Prepared): Promise<'sent' | 'failed'> {
    let outcome: 'sent' | 'failed' = 'failed';
    try {
      const email = renderReviewRequest({
        storeName: message.storeName,
        reference: message.reference,
        buyerName: message.buyerName,
        reviewUrl: message.reviewUrl,
        reminder: message.reminder,
        contactEmail: message.contactEmail,
        test: message.isTest,
      });
      const result = await this.sender!.send({
        to: message.to,
        ...email,
        fromName: message.storeName,
        ...(message.contactEmail ? { replyTo: message.contactEmail } : {}),
      });
      if (result.success) outcome = 'sent';
      else this.log(`review e-mail not delivered: ${scrub(result.error ?? 'unknown error')}`);
    } catch (error) {
      this.log(`review e-mail failed: ${scrub(error instanceof Error ? error.message : String(error))}`);
    }
    await this.runner.run(tenantId, () => this.ledger.settle(message.subject, outcome));
    return outcome;
  }

  private async sendWhatsapp(tenantId: string, message: Prepared): Promise<'sent' | 'failed' | 'skipped'> {
    const text = renderReviewRequestWhatsapp({ reminder: message.reminder, storeName: message.storeName, reference: message.reference, buyerName: message.buyerName, reviewUrl: message.reviewUrl });
    if (!text) {
      await this.runner.run(tenantId, () => this.ledger.settle(message.subject, 'skipped_no_link'));
      return 'skipped';
    }
    const result = await this.whatsapp.send({ tenantId, storeId: message.storeId, phone: message.to, text });
    await this.runner.run(tenantId, () => this.ledger.settle(message.subject, result === 'sent' ? 'sent' : result === 'no_channel' ? 'skipped_no_channel' : 'failed'));
    return result === 'sent' ? 'sent' : result === 'no_channel' ? 'skipped' : 'failed';
  }
}
