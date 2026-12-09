import { BusinessRuleError, NotFoundError, ValidationError } from '../../../shared/domain/errors';
import { assertCents, assertPositiveInt, optionalText, requireText } from '../../../shared/domain/validation';
import { shipmentTrackingUrl } from './carriers';
import { parseShippingAddress, type ShippingAddress } from './shipping-address';

export type OrderStatus = 'pending_payment' | 'paid' | 'in_fulfillment' | 'completed' | 'cancelled';
export type ShipmentStatus = 'pending' | 'posted' | 'in_transit' | 'delivered' | 'failed' | 'cancelled';

export interface OrderItem {
  id: string;
  productId: string | null;
  description: string;
  quantity: number;
  unitPriceCents: number;
}

export interface ShipmentItem {
  orderItemId: string;
  quantity: number;
}

export interface Shipment {
  id: string;
  /** Free-text carrier name (what the buyer sees). */
  carrier: string | null;
  /** Code of a carrier from the catalog (`GET /v1/carriers`), when the operator picked one. */
  carrierCode: string | null;
  trackingCode: string | null;
  /** Derived from the carrier and the tracking code; never stored. */
  trackingUrl: string | null;
  status: ShipmentStatus;
  /** ISO calendar date (YYYY-MM-DD) */
  estimatedDeliveryDate: string | null;
  contactName: string | null;
  contactPhone: string | null;
  notes: string | null;
  items: ShipmentItem[];
  createdAt: Date;
  updatedAt: Date;
}

export interface OrderSnapshot {
  id: string;
  tenantId: string;
  storeId: string;
  customerId: string;
  status: OrderStatus;
  totalCents: number;
  notes: string | null;
  /** Where the goods go; null for pickup or when not informed yet. */
  shippingAddress: ShippingAddress | null;
  items: OrderItem[];
  shipments: Shipment[];
  /** When payment was confirmed (webhook or manual); the base for the platform's revenue fee. */
  paidAt: Date | null;
  /** Money returned to the buyer so far (succeeded refunds). Changed only by the refund use cases, never by `save`. */
  refundedCents: number;
  /**
   * Placed while the store's gateway credentials were a sandbox key. Decided once at creation from the store's mode at that
   * moment and never changed; test orders are excluded from revenue, GMV and the platform fee base.
   */
  isTest: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface NewOrderItem {
  productId: string | null;
  description: unknown;
  quantity: unknown;
  unitPriceCents: unknown;
}

export interface ShipmentDetails {
  carrier?: string | null;
  carrierCode?: string | null;
  trackingCode?: string | null;
  estimatedDeliveryDate?: string | null;
  contactName?: string | null;
  contactPhone?: string | null;
  notes?: string | null;
}

export interface ShipmentPatch extends ShipmentDetails {
  status?: ShipmentStatus;
}

const SHIPMENT_TRANSITIONS: Record<ShipmentStatus, readonly ShipmentStatus[]> = {
  pending: ['posted', 'cancelled'],
  posted: ['in_transit', 'delivered', 'failed', 'cancelled'],
  in_transit: ['delivered', 'failed'],
  failed: ['in_transit', 'cancelled'],
  delivered: [],
  cancelled: [],
};

const TRACKING_RE = /^[A-Za-z0-9._-]{3,64}$/;
const CARRIER_CODE_RE = /^[a-z0-9_]{2,30}$/;

function withTrackingUrl(shipment: Shipment): Shipment {
  return { ...shipment, trackingUrl: shipmentTrackingUrl(shipment) };
}
const PHONE_RE = /^\+?[0-9 ()-]{8,20}$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function isActive(shipment: Shipment): boolean {
  return shipment.status !== 'cancelled';
}

function text(current: string | null, value: unknown, field: string, max: number): string | null {
  return value === undefined ? current : optionalText(value, field, max);
}

function validDate(value: string): boolean {
  const match = DATE_RE.exec(value);
  if (!match) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

export class Order {
  private constructor(private readonly state: OrderSnapshot) {}

  static create(
    input: { id: string; tenantId: string; storeId: string; customerId: string; items: NewOrderItem[]; notes?: unknown; shippingAddress?: unknown; isTest?: boolean },
    newItemId: () => string,
    now: Date,
  ): Order {
    if (!Array.isArray(input.items) || input.items.length === 0) {
      throw new ValidationError('an order needs at least one item');
    }
    if (input.items.length > 500) throw new ValidationError('an order can have at most 500 items');

    const items: OrderItem[] = input.items.map((item, index) => {
      assertPositiveInt(item.quantity, `items[${index}].quantity`);
      assertCents(item.unitPriceCents, `items[${index}].unitPriceCents`);
      return {
        id: newItemId(),
        productId: item.productId,
        description: requireText(item.description, `items[${index}].description`, 1, 300),
        quantity: item.quantity,
        unitPriceCents: item.unitPriceCents,
      };
    });

    const totalCents = items.reduce((sum, item) => sum + item.quantity * item.unitPriceCents, 0);
    if (!Number.isSafeInteger(totalCents)) throw new ValidationError('order total is too large');

    return new Order({
      id: input.id,
      tenantId: input.tenantId,
      storeId: input.storeId,
      customerId: input.customerId,
      status: 'pending_payment',
      totalCents,
      notes: optionalText(input.notes, 'notes', 2000),
      shippingAddress: parseShippingAddress(input.shippingAddress),
      items,
      shipments: [],
      paidAt: null,
      refundedCents: 0,
      isTest: input.isTest === true,
      createdAt: now,
      updatedAt: now,
    });
  }

  static rehydrate(snapshot: OrderSnapshot): Order {
    return new Order(structuredClone(snapshot));
  }

  toSnapshot(): OrderSnapshot {
    const snapshot = structuredClone(this.state);
    snapshot.shipments = snapshot.shipments.map(withTrackingUrl);
    return snapshot;
  }

  get id(): string {
    return this.state.id;
  }

  get status(): OrderStatus {
    return this.state.status;
  }

  /** Quantity of an item not yet assigned to any non-cancelled shipment. */
  remainingQuantity(orderItemId: string): number {
    const item = this.state.items.find((candidate) => candidate.id === orderItemId);
    if (!item) throw new NotFoundError('Order item', orderItemId);
    const allocated = this.state.shipments
      .filter(isActive)
      .flatMap((shipment) => shipment.items)
      .filter((shipmentItem) => shipmentItem.orderItemId === orderItemId)
      .reduce((sum, shipmentItem) => sum + shipmentItem.quantity, 0);
    return item.quantity - allocated;
  }

  markPaid(now: Date): void {
    if (this.state.status !== 'pending_payment') {
      throw new BusinessRuleError(`order is ${this.state.status}; only pending_payment orders can be marked as paid`);
    }
    this.state.status = 'paid';
    this.state.paidAt = now;
    this.state.updatedAt = now;
  }

  /** Staff can correct where the order goes and its notes until it is delivered or cancelled. `undefined` keeps, `null` clears. */
  updateDetails(input: { shippingAddress?: unknown; notes?: unknown }, now: Date): void {
    if (input.shippingAddress === undefined && input.notes === undefined) throw new ValidationError('nothing to update');
    if (this.state.status === 'cancelled' || this.state.status === 'completed') {
      throw new BusinessRuleError(`order is already ${this.state.status}`);
    }
    if (input.shippingAddress !== undefined) this.state.shippingAddress = parseShippingAddress(input.shippingAddress);
    if (input.notes !== undefined) this.state.notes = optionalText(input.notes, 'notes', 2000);
    this.state.updatedAt = now;
  }

  cancel(now: Date): void {
    if (this.state.status === 'cancelled' || this.state.status === 'completed') {
      throw new BusinessRuleError(`order is already ${this.state.status}`);
    }
    if (this.state.shipments.some((shipment) => shipment.status !== 'pending' && shipment.status !== 'cancelled')) {
      throw new BusinessRuleError('order has shipments in progress; cancel or resolve them first');
    }
    for (const shipment of this.state.shipments) {
      if (shipment.status === 'pending') {
        shipment.status = 'cancelled';
        shipment.updatedAt = now;
      }
    }
    this.state.status = 'cancelled';
    this.state.updatedAt = now;
  }

  addShipment(
    input: { id: string; allocations: ShipmentItem[] } & ShipmentDetails,
    now: Date,
  ): Shipment {
    if (this.state.status !== 'paid' && this.state.status !== 'in_fulfillment') {
      throw new BusinessRuleError(`cannot create shipments for an order that is ${this.state.status}`);
    }
    if (!Array.isArray(input.allocations) || input.allocations.length === 0) {
      throw new ValidationError('a shipment needs at least one item');
    }

    const seen = new Set<string>();
    for (const [index, allocation] of input.allocations.entries()) {
      assertPositiveInt(allocation.quantity, `allocations[${index}].quantity`);
      if (seen.has(allocation.orderItemId)) throw new ValidationError('duplicate item in shipment');
      seen.add(allocation.orderItemId);
      const remaining = this.remainingQuantity(allocation.orderItemId);
      if (allocation.quantity > remaining) {
        throw new BusinessRuleError(
          `item ${allocation.orderItemId}: requested ${allocation.quantity} but only ${remaining} remaining`,
        );
      }
    }

    const shipment: Shipment = {
      id: input.id,
      carrier: null,
      carrierCode: null,
      trackingCode: null,
      trackingUrl: null,
      status: 'pending',
      estimatedDeliveryDate: null,
      contactName: null,
      contactPhone: null,
      notes: null,
      items: input.allocations.map(({ orderItemId, quantity }) => ({ orderItemId, quantity })),
      createdAt: now,
      updatedAt: now,
    };
    this.applyDetails(shipment, input);

    this.state.shipments.push(shipment);
    this.recomputeStatus();
    this.state.updatedAt = now;
    return withTrackingUrl(structuredClone(shipment));
  }

  updateShipment(shipmentId: string, patch: ShipmentPatch, now: Date): Shipment {
    const shipment = this.state.shipments.find((candidate) => candidate.id === shipmentId);
    if (!shipment) throw new NotFoundError('Shipment', shipmentId);
    if (shipment.status === 'delivered' || shipment.status === 'cancelled') {
      throw new BusinessRuleError(`shipment is ${shipment.status} and can no longer be changed`);
    }

    // Work on a copy so a rejected patch leaves the aggregate untouched
    const draft = structuredClone(shipment);
    this.applyDetails(draft, patch);

    if (patch.status !== undefined && patch.status !== draft.status) {
      if (!SHIPMENT_TRANSITIONS[draft.status].includes(patch.status)) {
        throw new BusinessRuleError(`cannot move shipment from ${draft.status} to ${patch.status}`);
      }
      if (patch.status === 'posted' && !draft.carrier) {
        throw new BusinessRuleError('a carrier is required before marking a shipment as posted');
      }
      draft.status = patch.status;
    }

    draft.updatedAt = now;
    Object.assign(shipment, draft);
    this.recomputeStatus();
    this.state.updatedAt = now;
    return withTrackingUrl(structuredClone(shipment));
  }

  private applyDetails(shipment: Shipment, details: ShipmentDetails): void {
    shipment.carrier = text(shipment.carrier, details.carrier, 'carrier', 100);
    if (details.carrierCode !== undefined) {
      const code = optionalText(details.carrierCode, 'carrierCode', 30);
      if (code !== null && !CARRIER_CODE_RE.test(code)) throw new ValidationError('carrierCode must be a carrier code from GET /v1/carriers');
      shipment.carrierCode = code;
    }

    if (details.trackingCode !== undefined) {
      const code = optionalText(details.trackingCode, 'trackingCode', 64);
      if (code !== null && !TRACKING_RE.test(code)) {
        throw new ValidationError('trackingCode must have 3-64 characters (letters, digits, dot, underscore, hyphen)');
      }
      shipment.trackingCode = code;
    }

    if (details.estimatedDeliveryDate !== undefined) {
      const date = optionalText(details.estimatedDeliveryDate, 'estimatedDeliveryDate', 10);
      if (date !== null && !validDate(date)) throw new ValidationError('estimatedDeliveryDate must be a valid YYYY-MM-DD date');
      shipment.estimatedDeliveryDate = date;
    }

    shipment.contactName = text(shipment.contactName, details.contactName, 'contactName', 200);

    if (details.contactPhone !== undefined) {
      const phone = optionalText(details.contactPhone, 'contactPhone', 20);
      if (phone !== null && !PHONE_RE.test(phone)) throw new ValidationError('contactPhone is invalid');
      shipment.contactPhone = phone;
    }

    shipment.notes = text(shipment.notes, details.notes, 'notes', 2000);
  }

  private recomputeStatus(): void {
    if (this.state.status === 'cancelled' || this.state.status === 'pending_payment') return;

    const active = this.state.shipments.filter(isActive);
    const fullyAllocated = this.state.items.every((item) => this.remainingQuantity(item.id) === 0);

    if (active.length > 0 && fullyAllocated && active.every((shipment) => shipment.status === 'delivered')) {
      this.state.status = 'completed';
    } else if (active.length > 0) {
      this.state.status = 'in_fulfillment';
    } else {
      this.state.status = 'paid';
    }
  }
}
