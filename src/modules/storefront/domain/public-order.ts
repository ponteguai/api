import type { OrderSnapshot, ShipmentStatus } from '../../orders/domain/order';

export interface PublicOrderView {
  reference: string;
  status: OrderSnapshot['status'];
  /** A test order (the store was in test mode when it was placed): no real payment is expected. */
  isTest: boolean;
  totalCents: number;
  createdAt: Date;
  store: { name: string; slug: string };
  /** The buyer's own delivery address, so they can check where it goes. */
  shippingAddress: OrderSnapshot['shippingAddress'];
  items: { description: string; quantity: number; unitPriceCents: number }[];
  shipments: {
    status: ShipmentStatus;
    carrier: string | null;
    trackingCode: string | null;
    /** Carrier tracking page for this code, when the carrier is known and has one. */
    trackingUrl: string | null;
    estimatedDeliveryDate: string | null;
    items: { description: string; quantity: number }[];
    /** Newest first. Only what the buyer may see: no source, raw payload or internal ids. */
    events: { occurredAt: Date; status: ShipmentStatus | null; description: string; location: string | null }[];
  }[];
  payment: { status: string; checkoutUrl: string | null } | null;
  /**
   * The store takes payments online now (it has a payment gateway). When false, the order is reviewed by the store,
   * which contacts the buyer to arrange the payment: storefronts show "pedido em verificação" instead of a pay button.
   */
  onlinePayments: boolean;
  /** Money returned to the buyer; null while nothing was refunded or is being refunded. */
  refund: { status: 'pending' | 'partial' | 'full'; refundedCents: number; pendingCents: number } | null;
}

/** The parts of a stored shipment event that may reach a buyer. */
export interface PublicShipmentEventSource {
  shipmentId: string;
  occurredAt: Date;
  status: ShipmentStatus | null;
  description: string;
  location: string | null;
  visibleToBuyer: boolean;
}

/**
 * What a customer may see about their order. Deliberately omits internal ids, notes,
 * contact details and anything about the tenant beyond the store's public name.
 */
export function toPublicOrder(
  order: OrderSnapshot,
  /** `onlinePayments`: whether the store has a payment gateway now (assumed when unknown). */
  store: { name: string; slug: string; onlinePayments?: boolean },
  payment: { status: string; checkoutUrl: string | null } | null,
  events: readonly PublicShipmentEventSource[] = [],
  pendingRefundCents = 0,
): PublicOrderView {
  const descriptionOf = new Map(order.items.map((item) => [item.id, item.description]));
  return {
    reference: order.id.slice(0, 8).toUpperCase(),
    status: order.status,
    isTest: order.isTest,
    totalCents: order.totalCents,
    createdAt: order.createdAt,
    store: { name: store.name, slug: store.slug },
    shippingAddress: order.shippingAddress,
    items: order.items.map((item) => ({
      description: item.description,
      quantity: item.quantity,
      unitPriceCents: item.unitPriceCents,
    })),
    shipments: order.shipments
      .filter((shipment) => shipment.status !== 'cancelled')
      .map((shipment) => ({
        status: shipment.status,
        carrier: shipment.carrier,
        trackingCode: shipment.trackingCode,
        trackingUrl: shipment.trackingUrl,
        estimatedDeliveryDate: shipment.estimatedDeliveryDate,
        items: shipment.items.map((item) => ({
          description: descriptionOf.get(item.orderItemId) ?? 'Item',
          quantity: item.quantity,
        })),
        events: events
          .filter((event) => event.shipmentId === shipment.id && event.visibleToBuyer)
          .map(({ occurredAt, status, description, location }) => ({ occurredAt, status, description, location })),
      })),
    payment,
    onlinePayments: store.onlinePayments ?? true,
    refund:
      order.refundedCents > 0 || pendingRefundCents > 0
        ? {
            status: order.refundedCents >= order.totalCents ? 'full' : order.refundedCents > 0 ? 'partial' : 'pending',
            refundedCents: order.refundedCents,
            pendingCents: pendingRefundCents,
          }
        : null,
  };
}
