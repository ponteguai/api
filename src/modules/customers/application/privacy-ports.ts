/** Everything the platform holds about one customer (a buyer), as handed to the data subject on request (LGPD art. 18, II and V). */
export interface CustomerDataExport {
  generatedAt: Date;
  customer: { id: string; name: string; phone: string | null; email: string | null; kind: string; createdAt: Date };
  orders: {
    id: string;
    storeId: string;
    status: string;
    isTest: boolean;
    totalCents: number;
    refundedCents: number;
    notes: string | null;
    shippingAddress: unknown;
    createdAt: Date;
    paidAt: Date | null;
    items: { description: string; quantity: number; unitPriceCents: number }[];
    shipments: {
      carrier: string | null;
      trackingCode: string | null;
      status: string;
      estimatedDeliveryDate: string | null;
      contactName: string | null;
      contactPhone: string | null;
      notes: string | null;
      events: { occurredAt: Date; status: string | null; description: string; location: string | null }[];
    }[];
    payments: { provider: string; status: string; amountCents: number; createdAt: Date }[];
    refunds: { status: string; amountCents: number; reason: string; createdAt: Date }[];
    /** What the customer said about the order after delivery, when they did. */
    review: { rating: number; comment: string | null; createdAt: Date } | null;
  }[];
  /** Custom (off-catalog) requests made from the customer's WhatsApp number. */
  orderRequests: { createdAt: Date; status: string; contactName: string | null; items: unknown; notes: string | null }[];
  /** WhatsApp conversations with the customer's number, with every message. */
  conversations: {
    startedAt: Date;
    contactName: string | null;
    messages: { at: Date; direction: 'in' | 'out'; sender: string; text: string }[];
  }[];
}

export interface CustomerErasureReport {
  orders: number;
  shipments: number;
  orderRequests: number;
  conversations: number;
  messages: number;
}

/** Reads and erases the personal data tied to one customer across tables. Runs inside the caller's tenant transaction. */
export interface CustomerPrivacyRepository {
  collect(customerId: string, now: Date): Promise<CustomerDataExport | null>;
  /** Orders of the customer that are still open (waiting for payment or being fulfilled). */
  countOpenOrders(customerId: string): Promise<number>;
  /** Clears the personal data in orders, shipments, requests and conversations. Does not touch the customer row itself. */
  erase(customerId: string): Promise<CustomerErasureReport>;
}

export const CUSTOMER_PRIVACY_REPOSITORY = Symbol('CustomerPrivacyRepository');
