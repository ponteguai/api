import type { Customer } from '../../../customers/domain/customer';
import type { Product } from '../../../catalog/domain/product';
import type { OrderRequest } from '../../../assistant/domain/conversation';
import type { OrderSummary } from '../../../orders/application/ports';
import type { OrderDetail } from '../../../orders/application/use-cases';
import type { ShipmentEventRecord } from '../../../orders/application/shipment-events';
import type { Shipment } from '../../../orders/domain/order';
import type { Refund } from '../../../payments/domain/refund';
import type { Payment } from '../../../payments/domain/payment';

import type { StoreView } from '../../../tenancy/application/use-cases';

/** `a1b2c3d4-...` -> `A1B2C3D4`: the short reference people use for an order. */
export const orderReference = (id: string): string => id.slice(0, 8).toUpperCase();

const iso = (value: Date | null | undefined): string | null => (value ? value.toISOString() : null);

/** How many characters of a long description a list shows (the full text is in the detail tool). */
const PREVIEW = 300;
const preview = (text: string | null): string | null => (text && text.length > PREVIEW ? `${text.slice(0, PREVIEW)}…` : text);

export function presentStore(store: StoreView) {
  return {
    id: store.id,
    name: store.name,
    slug: store.slug,
    status: store.status,
    /** `test`: the gateway key is a sandbox key, so new orders are test orders (not revenue); `none`: no gateway credentials. */
    paymentsMode: store.paymentsMode,
    description: store.description,
    logoUrl: store.logoUrl,
    primaryColor: store.primaryColor,
    contactEmail: store.contactEmail,
    contactPhone: store.contactPhone,
    externalFrontendUrl: store.externalFrontendUrl,
    allowedOrigins: store.allowedOrigins,
    notifyBuyersOnShipment: store.notifyBuyersOnShipment,
    notifyBuyersOnRefund: store.notifyBuyersOnRefund,
    notifyBuyersWhatsappOnOrder: store.notifyBuyersWhatsappOnOrder,
    notifyBuyersWhatsappOnShipment: store.notifyBuyersWhatsappOnShipment,
    notifyBuyersWhatsappOnRefund: store.notifyBuyersWhatsappOnRefund,
    notifyBuyersWhatsappOnUnpaid: store.notifyBuyersWhatsappOnUnpaid,
    handoffAlertPhone: store.handoffAlertPhone,
    notifyBuyersReviewEmail: store.notifyBuyersReviewEmail,
    notifyBuyersReviewWhatsapp: store.notifyBuyersReviewWhatsapp,
    banners: store.banners,
  };
}

export function presentProduct(product: Product, options: { full: boolean }) {
  return {
    id: product.id,
    sku: product.sku,
    name: product.name,
    description: options.full ? product.description : preview(product.description),
    brand: product.brand,
    tags: product.tags,
    retailPriceCents: product.retailPriceCents,
    wholesalePriceCents: product.wholesalePriceCents,
    active: product.active,
    imageUrls: product.imageUrls,
    createdAt: iso(product.createdAt),
  };
}

export function presentCustomer(customer: Customer) {
  return { id: customer.id, name: customer.name, phone: customer.phone, email: customer.email, kind: customer.kind, createdAt: iso(customer.createdAt) };
}

export function presentOrderSummary(order: OrderSummary) {
  return {
    id: order.id,
    reference: orderReference(order.id),
    store: { id: order.storeId, name: order.storeName },
    customer: { id: order.customerId, name: order.customerName },
    status: order.status,
    /** A test order (the store was in test mode): not revenue, no real payment. */
    isTest: order.isTest,
    totalCents: order.totalCents,
    refundedCents: order.refundedCents,
    paidAt: iso(order.paidAt),
    createdAt: iso(order.createdAt),
  };
}

export function presentEvent(event: ShipmentEventRecord) {
  return {
    id: event.id,
    occurredAt: iso(event.occurredAt),
    status: event.status,
    description: event.description,
    location: event.location,
    source: event.source,
    visibleToBuyer: event.visibleToBuyer,
  };
}

export function presentShipment(shipment: Shipment, events?: ShipmentEventRecord[]) {
  return {
    id: shipment.id,
    status: shipment.status,
    carrier: shipment.carrier,
    carrierCode: shipment.carrierCode,
    trackingCode: shipment.trackingCode,
    trackingUrl: shipment.trackingUrl,
    estimatedDeliveryDate: shipment.estimatedDeliveryDate,
    contactName: shipment.contactName,
    contactPhone: shipment.contactPhone,
    notes: shipment.notes,
    items: shipment.items.map((item) => ({ orderItemId: item.orderItemId, quantity: item.quantity })),
    createdAt: iso(shipment.createdAt),
    updatedAt: iso(shipment.updatedAt),
    ...(events ? { events: events.map(presentEvent) } : {}),
  };
}

export function presentPayment(payment: Payment) {
  return { provider: payment.provider, status: payment.status, amountCents: payment.amountCents, createdAt: iso(payment.createdAt) };
}

export function presentRefund(refund: Refund) {
  return { id: refund.id, amountCents: refund.amountCents, status: refund.status, reason: refund.reason, source: refund.source, createdAt: iso(refund.createdAt) };
}

export function presentOrderDetail(order: OrderDetail, extra: { shipmentEvents: Map<string, ShipmentEventRecord[]>; payments: Payment[]; refunds: Refund[] }) {
  return {
    id: order.id,
    reference: orderReference(order.id),
    status: order.status,
    isTest: order.isTest,
    totalCents: order.totalCents,
    refundedCents: order.refundedCents,
    notes: order.notes,
    shippingAddress: order.shippingAddress,
    paidAt: iso(order.paidAt),
    createdAt: iso(order.createdAt),
    updatedAt: iso(order.updatedAt),
    customer: order.customer,
    store: order.store,
    items: order.items.map((item) => ({ id: item.id, description: item.description, quantity: item.quantity, unitPriceCents: item.unitPriceCents })),
    shipments: order.shipments.map((shipment) => presentShipment(shipment, extra.shipmentEvents.get(shipment.id))),
    payments: extra.payments.map(presentPayment),
    // Read-only: refunds cannot be requested through the MCP server
    refunds: { totalRefundedCents: order.refundedCents, items: extra.refunds.map(presentRefund) },
  };
}

/** The result of a change to an order: where it stands now (not the whole order). */
export function presentOrderChange(order: { id: string; status: string; isTest: boolean; totalCents: number; paidAt: Date | null; updatedAt: Date }) {
  return { id: order.id, reference: orderReference(order.id), status: order.status, isTest: order.isTest, totalCents: order.totalCents, paidAt: iso(order.paidAt), updatedAt: iso(order.updatedAt) };
}

export function presentOrderRequest(request: OrderRequest) {
  return {
    id: request.id,
    storeId: request.storeId,
    status: request.status,
    contactName: request.contactName,
    contactPhone: request.contactPhone,
    items: request.items.map((item) => ({ description: item.description, quantity: item.quantity, ...(item.notes ? { notes: item.notes } : {}) })),
    notes: request.notes,
    orderId: request.orderId,
    createdAt: iso(request.createdAt),
    resolvedAt: iso(request.resolvedAt),
  };
}
