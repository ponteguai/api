import { randomUUID } from 'node:crypto';
import type { TenantTransactionRunner } from '../../../shared/application/tenant-transaction-runner.port';
import { NotFoundError, ValidationError } from '../../../shared/domain/errors';
import type { Page } from '../../../shared/domain/pagination';
import { assertUuid } from '../../../shared/domain/validation';
import { unitPriceFor } from '../../catalog/domain/product';
import {
  Order,
  type NewOrderItem,
  type OrderSnapshot,
  type OrderStatus,
  type Shipment,
  type ShipmentDetails,
  type ShipmentItem,
  type ShipmentPatch,
} from '../domain/order';
import { CarrierRegistry, prepareCarrierFields } from './carrier-gateway';
import { NO_AUDIT, type AuditLogger } from '../../audit/application/audit';
import { AUDIT_ACTIONS, fieldChanges } from '../../audit/domain/audit';
import type { OrderRepository, OrderSummary, OrderingCatalog } from './ports';
import { newStatusEvent, type ShipmentEventRepository } from './shipment-events';
import { NO_SHIPMENT_NOTIFICATIONS, type ShipmentNotifier } from './shipment-notifications';

interface Clock {
  newId: () => string;
  now: () => Date;
}

const defaultClock: Clock = { newId: randomUUID, now: () => new Date() };

export type OrderItemInput =
  | { productId: string; quantity: unknown }
  | { productId?: undefined; description: unknown; unitPriceCents: unknown; quantity: unknown };

export class CreateOrder {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly orders: OrderRepository,
    private readonly catalog: OrderingCatalog,
    private readonly clock: Clock = defaultClock,
    private readonly audit: AuditLogger = NO_AUDIT,
  ) {}

  async execute(
    tenantId: string,
    input: { storeId: string; customerId: string; items: OrderItemInput[]; notes?: unknown; shippingAddress?: unknown },
  ): Promise<OrderSnapshot> {
    assertUuid(input.storeId, 'storeId');
    assertUuid(input.customerId, 'customerId');
    if (!Array.isArray(input.items)) throw new ValidationError('items must be a list');
    for (const item of input.items) {
      if (item.productId !== undefined) assertUuid(item.productId, 'items[].productId');
    }

    return this.runner.run(tenantId, async () => {
      const kind = await this.catalog.findCustomerKind(input.customerId);
      if (!kind) throw new NotFoundError('Customer', input.customerId);

      const productIds = [...new Set(input.items.flatMap((item) => (item.productId ? [item.productId] : [])))];
      const products = new Map((await this.catalog.findProducts(productIds)).map((product) => [product.id, product]));

      // Prices for catalog items always come from the database, never from the caller.
      const items: NewOrderItem[] = input.items.map((item) => {
        if (item.productId === undefined) {
          return { productId: null, description: item.description, quantity: item.quantity, unitPriceCents: item.unitPriceCents };
        }
        const product = products.get(item.productId);
        if (!product) throw new NotFoundError('Product', item.productId);
        if (!product.active) throw new ValidationError(`product ${product.name} is not available`);
        return {
          productId: product.id,
          description: product.name,
          quantity: item.quantity,
          unitPriceCents: unitPriceFor(product, kind),
        };
      });

      const order = Order.create(
        { id: this.clock.newId(), tenantId, storeId: input.storeId, customerId: input.customerId, items, notes: input.notes, shippingAddress: input.shippingAddress },
        this.clock.newId,
        this.clock.now(),
      );
      await this.orders.insert(order);
      await this.audit.record({
        tenantId,
        storeId: input.storeId,
        action: AUDIT_ACTIONS.orderCreated,
        entityType: 'order',
        entityId: order.id,
        summary: `Order ${order.id.slice(0, 8).toUpperCase()} created`,
        changes: { status: order.toSnapshot().status, totalCents: order.toSnapshot().totalCents, storeId: input.storeId, itemCount: items.length },
      });
      return order.toSnapshot();
    });
  }
}

/** Loads an order with a row lock, applies `change`, and persists it. */
async function mutateOrder<T>(
  orders: OrderRepository,
  orderId: string,
  change: (order: Order) => T,
): Promise<T> {
  const order = await orders.findById(orderId, { forUpdate: true });
  if (!order) throw new NotFoundError('Order', orderId);
  const result = change(order);
  await orders.save(order);
  return result;
}

export class MarkOrderPaid {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly orders: OrderRepository,
    private readonly clock: Clock = defaultClock,
    private readonly audit: AuditLogger = NO_AUDIT,
  ) {}

  async execute(tenantId: string, orderId: string): Promise<OrderSnapshot> {
    assertUuid(orderId, 'orderId');
    return this.runner.run(tenantId, async () => {
      const { before, after: snapshot } = await mutateOrder(this.orders, orderId, (order) => {
        const before = order.toSnapshot();
        order.markPaid(this.clock.now());
        return { before, after: order.toSnapshot() };
      });
      await this.audit.record({
        tenantId,
        storeId: snapshot.storeId,
        action: AUDIT_ACTIONS.orderMarkedPaid,
        entityType: 'order',
        entityId: orderId,
        summary: `Order ${orderId.slice(0, 8).toUpperCase()} marked as paid manually`,
        changes: fieldChanges(before, snapshot, ['status']),
      });
      return snapshot;
    });
  }
}

export class CancelOrder {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly orders: OrderRepository,
    private readonly clock: Clock = defaultClock,
    private readonly audit: AuditLogger = NO_AUDIT,
  ) {}

  async execute(tenantId: string, orderId: string): Promise<OrderSnapshot> {
    assertUuid(orderId, 'orderId');
    return this.runner.run(tenantId, async () => {
      const { before, after: snapshot } = await mutateOrder(this.orders, orderId, (order) => {
        const before = order.toSnapshot();
        order.cancel(this.clock.now());
        return { before, after: order.toSnapshot() };
      });
      await this.audit.record({
        tenantId,
        storeId: snapshot.storeId,
        action: AUDIT_ACTIONS.orderCancelled,
        entityType: 'order',
        entityId: orderId,
        summary: `Order ${orderId.slice(0, 8).toUpperCase()} cancelled`,
        changes: fieldChanges(before, snapshot, ['status']),
      });
      return snapshot;
    });
  }
}

export class AddShipment {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly orders: OrderRepository,
    private readonly clock: Clock = defaultClock,
    private readonly carriers: CarrierRegistry = new CarrierRegistry(),
    private readonly events: ShipmentEventRepository | null = null,
    private readonly audit: AuditLogger = NO_AUDIT,
  ) {}

  async execute(
    tenantId: string,
    orderId: string,
    input: { items: ShipmentItem[]; force?: boolean } & ShipmentDetails,
  ): Promise<Shipment> {
    assertUuid(orderId, 'orderId');
    if (!Array.isArray(input.items)) throw new ValidationError('items must be a list');
    for (const item of input.items) assertUuid(item.orderItemId, 'items[].orderItemId');

    const { items, force, ...rawDetails } = input;
    const details = prepareCarrierFields(this.carriers, rawDetails, null, force === true);
    return this.runner.run(tenantId, async () => {
      const shipment = await mutateOrder(this.orders, orderId, (order) =>
        order.addShipment({ id: this.clock.newId(), allocations: items, ...details }, this.clock.now()),
      );
      await this.events?.insert(newStatusEvent({ tenantId, shipmentId: shipment.id, status: 'pending', now: this.clock.now(), newId: this.clock.newId }));
      await this.audit.record({
        tenantId,
        action: AUDIT_ACTIONS.shipmentCreated,
        entityType: 'shipment',
        entityId: shipment.id,
        summary: `Shipment created for order ${orderId.slice(0, 8).toUpperCase()}`,
        changes: { orderId, status: shipment.status, carrier: shipment.carrier, carrierCode: shipment.carrierCode, trackingCode: shipment.trackingCode, estimatedDeliveryDate: shipment.estimatedDeliveryDate },
      });
      return shipment;
    });
  }
}

export class UpdateShipment {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly orders: OrderRepository,
    private readonly clock: Clock = defaultClock,
    private readonly notifier: ShipmentNotifier = NO_SHIPMENT_NOTIFICATIONS,
    private readonly carriers: CarrierRegistry = new CarrierRegistry(),
    private readonly events: ShipmentEventRepository | null = null,
    private readonly audit: AuditLogger = NO_AUDIT,
  ) {}

  async execute(tenantId: string, orderId: string, shipmentId: string, patch: ShipmentPatch & { force?: boolean }): Promise<Shipment> {
    assertUuid(orderId, 'orderId');
    assertUuid(shipmentId, 'shipmentId');
    const { force, ...rawPatch } = patch;
    const outcome = await this.runner.run(tenantId, async () => {
      const result = await mutateOrder(this.orders, orderId, (order) => {
        const current = order.toSnapshot().shipments.find((candidate) => candidate.id === shipmentId);
        const prepared = prepareCarrierFields(this.carriers, rawPatch, current ?? null, force === true);
        const previousStatus = current?.status;
        const shipment = order.updateShipment(shipmentId, prepared, this.clock.now());
        const descriptions = new Map(order.toSnapshot().items.map((item) => [item.id, item.description]));
        const items = shipment.items.map((item) => ({ description: descriptions.get(item.orderItemId) ?? 'Item do pedido', quantity: item.quantity }));
        return { shipment, before: current ?? null, previousStatus: previousStatus ?? shipment.status, items };
      });
      if (result.shipment.status !== result.previousStatus) {
        await this.events?.insert(newStatusEvent({ tenantId, shipmentId, status: result.shipment.status, now: this.clock.now(), newId: this.clock.newId }));
      }
      await this.audit.record({
        tenantId,
        action: AUDIT_ACTIONS.shipmentUpdated,
        entityType: 'shipment',
        entityId: shipmentId,
        summary: `Shipment of order ${orderId.slice(0, 8).toUpperCase()} updated${result.shipment.status !== result.previousStatus ? ` (${result.previousStatus} -> ${result.shipment.status})` : ''}`,
        // Contact name/phone and notes are personal: they show up by name only (`redactedFields`)
        changes: { orderId: { after: orderId }, ...fieldChanges(result.before ?? {}, result.shipment, ['status', 'carrier', 'carrierCode', 'trackingCode', 'estimatedDeliveryDate', 'contactName', 'contactPhone', 'notes']) },
      });
      return result;
    });
    // After the commit, and never awaited: a buyer e-mail can neither delay nor fail the update
    try {
      this.notifier.shipmentStatusChanged({ tenantId, orderId, shipment: outcome.shipment, previousStatus: outcome.previousStatus, items: outcome.items });
    } catch {
      // the notifier reports its own failures; the shipment is already saved
    }
    return outcome.shipment;
  }
}

export interface OrderDetail extends OrderSnapshot {
  customer: { id: string; name: string; phone: string | null; email: string | null; kind: 'retail' | 'wholesale' } | null;
  store: { id: string; name: string; slug: string } | null;
}

export class GetOrder {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly orders: OrderRepository,
  ) {}

  /** The order with who bought it and in which store, so screens need no extra lookups. */
  async execute(tenantId: string, orderId: string): Promise<OrderDetail> {
    assertUuid(orderId, 'orderId');
    return this.runner.run(tenantId, async () => {
      const order = await this.orders.findById(orderId);
      if (!order) throw new NotFoundError('Order', orderId);
      const snapshot = order.toSnapshot();
      return { ...snapshot, ...(await this.orders.findParties(snapshot.customerId, snapshot.storeId)) };
    });
  }
}

/** Corrects the delivery address and notes of an open order. */
export class UpdateOrder {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly orders: OrderRepository,
    private readonly clock: Clock = defaultClock,
    private readonly audit: AuditLogger = NO_AUDIT,
  ) {}

  async execute(tenantId: string, orderId: string, input: { shippingAddress?: unknown; notes?: unknown }): Promise<OrderSnapshot> {
    assertUuid(orderId, 'orderId');
    return this.runner.run(tenantId, async () => {
      const { before, after: snapshot } = await mutateOrder(this.orders, orderId, (order) => {
        const before = order.toSnapshot();
        order.updateDetails(input, this.clock.now());
        return { before, after: order.toSnapshot() };
      });
      await this.audit.record({
        tenantId,
        storeId: snapshot.storeId,
        action: AUDIT_ACTIONS.orderUpdated,
        entityType: 'order',
        entityId: orderId,
        summary: `Order ${orderId.slice(0, 8).toUpperCase()} details updated`,
        // The address and notes are personal data: only the names of the fields that changed are recorded
        changes: fieldChanges(before, snapshot, ['shippingAddress', 'notes']),
      });
      return snapshot;
    });
  }
}

const ORDER_STATUSES: readonly OrderStatus[] = ['pending_payment', 'paid', 'in_fulfillment', 'completed', 'cancelled'];
const PAYMENT_STATUSES = ['pending', 'paid', 'failed', 'canceled', 'refunded', 'partially_refunded'] as const;
const TEST_FILTERS = ['all', 'exclude', 'only'] as const;

export class ListOrders {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly orders: OrderRepository,
  ) {}

  async execute(
    tenantId: string,
    filter: { status?: string; storeId?: string; customerId?: string; q?: string; paymentStatus?: string; test?: string; from?: string | Date; to?: string | Date; limit?: number; offset?: number } = {},
  ): Promise<Page<OrderSummary>> {
    if (filter.status !== undefined && !ORDER_STATUSES.includes(filter.status as OrderStatus)) {
      throw new ValidationError(`status must be one of: ${ORDER_STATUSES.join(', ')}`);
    }
    if (filter.paymentStatus !== undefined && !(PAYMENT_STATUSES as readonly string[]).includes(filter.paymentStatus)) {
      throw new ValidationError(`paymentStatus must be one of: ${PAYMENT_STATUSES.join(', ')}`);
    }
    if (filter.test !== undefined && !(TEST_FILTERS as readonly string[]).includes(filter.test)) {
      throw new ValidationError(`test must be one of: ${TEST_FILTERS.join(', ')}`);
    }
    if (filter.storeId !== undefined) assertUuid(filter.storeId, 'storeId');
    if (filter.customerId !== undefined) assertUuid(filter.customerId, 'customerId');
    const from = parseInstant(filter.from, 'from');
    const to = parseInstant(filter.to, 'to');
    if (from && to && from > to) throw new ValidationError('from must not be after to');
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 100);
    const offset = Math.max(filter.offset ?? 0, 0);
    const search = filter.q?.trim().slice(0, 100) || undefined;
    const where = {
      status: filter.status as OrderStatus | undefined,
      storeId: filter.storeId,
      customerId: filter.customerId,
      search,
      paymentStatus: filter.paymentStatus,
      test: filter.test === 'exclude' ? ('exclude' as const) : filter.test === 'only' ? ('only' as const) : undefined,
      from,
      to,
    };
    return this.runner.run(tenantId, async () => ({
      items: await this.orders.list({ ...where, limit, offset }),
      total: await this.orders.count(where),
    }));
  }
}

function parseInstant(value: string | Date | undefined, field: string): Date | undefined {
  if (value === undefined) return undefined;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) throw new ValidationError(`${field} must be an ISO 8601 date or date-time`);
  return date;
}
