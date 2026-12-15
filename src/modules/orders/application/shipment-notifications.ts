import type { Shipment, ShipmentStatus } from '../domain/order';

/** What happened to a shipment, with what the buyer needs to know about it. */
export interface ShipmentChange {
  tenantId: string;
  orderId: string;
  shipment: Shipment;
  previousStatus: ShipmentStatus;
  items: { description: string; quantity: number }[];
}

/**
 * Tells the buyer about a shipment status change. Fire and forget: it never throws, never blocks the caller and
 * reports its own failures in the logs.
 */
export interface ShipmentNotifier {
  shipmentStatusChanged(change: ShipmentChange): void;
}

export const SHIPMENT_NOTIFIER = Symbol('ShipmentNotifier');

export const NO_SHIPMENT_NOTIFICATIONS: ShipmentNotifier = { shipmentStatusChanged: () => undefined };

/** What the notification needs to know besides the shipment, read in the tenant's scope. */
export interface ShipmentNotificationContext {
  /** Short reference shown to the buyer. */
  reference: string;
  buyerName: string | null;
  buyerEmail: string | null;
  storeName: string;
  /** Replies from the buyer go here. */
  storeContactEmail: string | null;
  /** The store's own frontend (its first allowed origin), when it has one: the e-mail links to it. */
  storeUrl: string | null;
  notifyBuyers: boolean;
  /** The order was placed in test mode: the e-mail is marked as a test. */
  isTest: boolean;
  storeId: string;
  /** The buyer's phone as typed, for the WhatsApp message. */
  buyerPhone: string | null;
  /** The store sends WhatsApp messages on shipment changes. */
  notifyWhatsapp: boolean;
}

export interface ShipmentNotificationReader {
  find(orderId: string): Promise<ShipmentNotificationContext | null>;
}

export type LedgerOutcome = 'sent' | 'failed' | 'skipped_opt_out' | 'skipped_no_email' | 'skipped_no_phone' | 'skipped_no_channel' | 'skipped_expired' | 'skipped_paid' | 'skipped_no_link' | 'skipped_reviewed';

export interface NotificationLedger {
  /** Records that (kind, subject, event) is being handled. Returns false when it was already recorded. `kind` defaults to `shipment_status`. */
  claim(entry: { tenantId: string; subjectId: string; event: string; kind?: LedgerKind }): Promise<boolean>;
  settle(entry: { subjectId: string; event: string; kind?: LedgerKind }, outcome: LedgerOutcome): Promise<void>;
}

export type LedgerKind = 'shipment_status' | 'refund' | 'shipment_status_whatsapp' | 'refund_whatsapp' | 'payment_reminder_whatsapp' | 'review_request' | 'review_request_whatsapp';

export const SHIPMENT_NOTIFICATION_READER = Symbol('ShipmentNotificationReader');
export const NOTIFICATION_LEDGER = Symbol('NotificationLedger');
