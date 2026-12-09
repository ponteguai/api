import { randomUUID } from 'node:crypto';
import type { TenantTransactionRunner } from '../../../shared/application/tenant-transaction-runner.port';
import { BusinessRuleError, NotFoundError, ValidationError } from '../../../shared/domain/errors';
import { assertUuid, optionalText, requireText } from '../../../shared/domain/validation';
import { NO_AUDIT, type AuditLogger } from '../../audit/application/audit';
import { AUDIT_ACTIONS } from '../../audit/domain/audit';
import type { ShipmentStatus } from '../domain/order';
import { pathTowards } from '../domain/shipment-events';
import { type CarrierEvent, type CarrierRegistry, type CarrierTrackingUpdate } from './carrier-gateway';
import type { OrderRepository } from './ports';
import { NO_SHIPMENT_NOTIFICATIONS, type ShipmentNotifier } from './shipment-notifications';

export interface ShipmentEventRecord {
  id: string;
  tenantId: string;
  shipmentId: string;
  occurredAt: Date;
  status: ShipmentStatus | null;
  description: string;
  location: string | null;
  /** `manual`, `carrier:<code>` (polled) or `webhook:<code>`. */
  source: string;
  externalId: string | null;
  visibleToBuyer: boolean;
  raw: unknown;
  createdAt: Date;
}

export interface ShipmentLocator {
  tenantId: string;
  orderId: string;
  storeId: string;
  shipmentId: string;
  trackingCode: string;
}

export interface ShipmentEventRepository {
  /** False when an event with the same external id already exists for the shipment (nothing is written). */
  insert(event: ShipmentEventRecord): Promise<boolean>;
  /** Newest first. */
  listForShipment(shipmentId: string): Promise<ShipmentEventRecord[]>;
  /** Newest first, every shipment of the order. */
  listForOrder(orderId: string): Promise<ShipmentEventRecord[]>;
  /** System scope: carriers report a tracking code before anyone knows the tenant. */
  findShipmentsByTracking(carrierCode: string, trackingCode: string): Promise<ShipmentLocator[]>;
  /** System scope: shipments of a polled carrier that are in transit and were not synced since `staleBefore`. */
  findDueForSync(carrierCode: string, staleBefore: Date, limit: number): Promise<ShipmentLocator[]>;
  /** Tenant scope, atomic: true for exactly one caller until the next `staleBefore`. */
  claimForSync(shipmentId: string, staleBefore: Date, now: Date): Promise<boolean>;
}

export const SHIPMENT_EVENT_REPOSITORY = Symbol('ShipmentEventRepository');

export const STATUS_DESCRIPTION: Record<ShipmentStatus, string> = {
  pending: 'Remessa criada',
  posted: 'Objeto postado',
  in_transit: 'Objeto em trânsito',
  delivered: 'Objeto entregue',
  failed: 'Problema na entrega',
  cancelled: 'Remessa cancelada',
};

const SENSITIVE_KEY = /token|secret|password|authorization|api[-_]?key|cpf|cnpj|e-?mail|phone|telefone|document/i;
const RAW_LIMIT = 6_000;

/** The carrier's payload as stored: sensitive-looking keys masked, and nothing larger than a few KB. */
export function sanitizeRaw(raw: unknown): unknown {
  if (raw === undefined || raw === null) return null;
  const mask = (value: unknown, depth: number): unknown => {
    if (depth > 6) return '[deep]';
    if (Array.isArray(value)) return value.slice(0, 50).map((item) => mask(item, depth + 1));
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, SENSITIVE_KEY.test(key) ? '[redacted]' : mask(item, depth + 1)]));
    }
    return typeof value === 'string' && value.length > 500 ? `${value.slice(0, 500)}…` : value;
  };
  const masked = mask(raw, 0);
  return JSON.stringify(masked).length > RAW_LIMIT ? { truncated: true } : masked;
}

export function newStatusEvent(input: { tenantId: string; shipmentId: string; status: ShipmentStatus; now: Date; newId?: () => string }): ShipmentEventRecord {
  return {
    id: (input.newId ?? randomUUID)(),
    tenantId: input.tenantId,
    shipmentId: input.shipmentId,
    occurredAt: input.now,
    status: input.status,
    description: STATUS_DESCRIPTION[input.status],
    location: null,
    source: 'manual',
    externalId: null,
    visibleToBuyer: true,
    raw: null,
    createdAt: input.now,
  };
}

interface Clock {
  newId: () => string;
  now: () => Date;
}
const defaultClock: Clock = { newId: randomUUID, now: () => new Date() };

/** A manual note on the timeline (e.g. "left the distribution center"). Does not change the shipment's status. */
export class RecordShipmentNote {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly orders: OrderRepository,
    private readonly events: ShipmentEventRepository,
    private readonly clock: Clock = defaultClock,
    private readonly audit: AuditLogger = NO_AUDIT,
  ) {}

  async execute(
    tenantId: string,
    orderId: string,
    shipmentId: string,
    input: { description: unknown; location?: unknown; occurredAt?: unknown; visibleToBuyer?: unknown },
  ): Promise<ShipmentEventRecord> {
    assertUuid(orderId, 'orderId');
    assertUuid(shipmentId, 'shipmentId');
    const description = requireText(input.description, 'description', 1, 500);
    const location = optionalText(input.location, 'location', 200);
    const now = this.clock.now();
    let occurredAt = now;
    if (input.occurredAt !== undefined && input.occurredAt !== null) {
      const parsed = typeof input.occurredAt === 'string' ? new Date(input.occurredAt) : null;
      if (!parsed || Number.isNaN(parsed.getTime())) throw new ValidationError('occurredAt must be an ISO 8601 date-time');
      if (parsed.getTime() > now.getTime() + 5 * 60_000) throw new BusinessRuleError('occurredAt cannot be in the future');
      occurredAt = parsed;
    }
    if (input.visibleToBuyer !== undefined && typeof input.visibleToBuyer !== 'boolean') throw new ValidationError('visibleToBuyer must be true or false');

    return this.runner.run(tenantId, async () => {
      const order = await this.orders.findById(orderId);
      const shipment = order?.toSnapshot().shipments.find((candidate) => candidate.id === shipmentId);
      if (!order || !shipment) throw new NotFoundError('Shipment', shipmentId);
      const event: ShipmentEventRecord = {
        id: this.clock.newId(),
        tenantId,
        shipmentId,
        occurredAt,
        status: shipment.status,
        description,
        location,
        source: 'manual',
        externalId: null,
        visibleToBuyer: input.visibleToBuyer !== false,
        raw: null,
        createdAt: now,
      };
      await this.events.insert(event);
      await this.audit.record({
        tenantId,
        action: AUDIT_ACTIONS.shipmentEventAdded,
        entityType: 'shipment_event',
        entityId: event.id,
        summary: `Note added to the timeline of a shipment of order ${orderId.slice(0, 8).toUpperCase()}`,
        changes: { shipmentId, status: event.status, source: event.source, visibleToBuyer: event.visibleToBuyer },
      });
      return event;
    });
  }
}

export class ListShipmentEvents {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly orders: OrderRepository,
    private readonly events: ShipmentEventRepository,
  ) {}

  async execute(tenantId: string, orderId: string, shipmentId: string): Promise<ShipmentEventRecord[]> {
    assertUuid(orderId, 'orderId');
    assertUuid(shipmentId, 'shipmentId');
    return this.runner.run(tenantId, async () => {
      const order = await this.orders.findById(orderId);
      if (!order?.toSnapshot().shipments.some((candidate) => candidate.id === shipmentId)) throw new NotFoundError('Shipment', shipmentId);
      return this.events.listForShipment(shipmentId);
    });
  }
}

export interface RecordedCarrierEvents {
  shipments: number;
  recorded: number;
  duplicates: number;
  statusChanges: number;
}

/**
 * The entry point of every carrier integration (webhook or polling): stores the events (deduplicated by external id)
 * and moves the shipment forward to the newest status they imply, never backwards. A status change goes through the same
 * buyer-notification path as a manual one.
 */
export class RecordCarrierEvents {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly orders: OrderRepository,
    private readonly events: ShipmentEventRepository,
    private readonly registry: CarrierRegistry,
    private readonly notifier: ShipmentNotifier = NO_SHIPMENT_NOTIFICATIONS,
    private readonly clock: Clock = defaultClock,
    private readonly audit: AuditLogger = NO_AUDIT,
  ) {}

  /** Webhook flow: shipments are located by carrier + tracking code across tenants. */
  async execute(carrierCode: string, source: 'webhook' | 'carrier', updates: CarrierTrackingUpdate[]): Promise<RecordedCarrierEvents> {
    const gateway = this.registry.get(carrierCode);
    if (!gateway) throw new NotFoundError('Carrier', carrierCode);
    const total: RecordedCarrierEvents = { shipments: 0, recorded: 0, duplicates: 0, statusChanges: 0 };
    for (const update of updates) {
      const code = gateway.normalizeTrackingCode(update.trackingCode);
      const targets = await this.runner.runAsSystem(() => this.events.findShipmentsByTracking(carrierCode, code));
      for (const target of targets) this.add(total, await this.applyTo(target, `${source}:${carrierCode}`, update.events));
    }
    return total;
  }

  /** Polling flow: the shipment is already known. */
  async executeFor(target: ShipmentLocator, carrierCode: string, events: CarrierEvent[]): Promise<RecordedCarrierEvents> {
    const total: RecordedCarrierEvents = { shipments: 0, recorded: 0, duplicates: 0, statusChanges: 0 };
    this.add(total, await this.applyTo(target, `carrier:${carrierCode}`, events));
    return total;
  }

  private add(total: RecordedCarrierEvents, part: RecordedCarrierEvents) {
    total.shipments += part.shipments;
    total.recorded += part.recorded;
    total.duplicates += part.duplicates;
    total.statusChanges += part.statusChanges;
  }

  private async applyTo(target: ShipmentLocator, source: string, incoming: CarrierEvent[]): Promise<RecordedCarrierEvents> {
    const result: RecordedCarrierEvents = { shipments: 1, recorded: 0, duplicates: 0, statusChanges: 0 };
    const now = this.clock.now();
    const sorted = [...incoming].sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime());
    const change = await this.runner.run(target.tenantId, async () => {
      const order = await this.orders.findById(target.orderId, { forUpdate: true });
      const before = order?.toSnapshot().shipments.find((candidate) => candidate.id === target.shipmentId);
      if (!order || !before) return null;
      const fresh: CarrierEvent[] = [];
      for (const event of sorted) {
        const stored = await this.events.insert({
          id: this.clock.newId(),
          tenantId: target.tenantId,
          shipmentId: target.shipmentId,
          occurredAt: event.occurredAt,
          status: event.status,
          description: requireText(event.description, 'description', 1, 500),
          location: optionalText(event.location, 'location', 200),
          source,
          externalId: requireText(event.externalId, 'externalId', 1, 200),
          visibleToBuyer: true,
          raw: sanitizeRaw(event.raw),
          createdAt: now,
        });
        if (stored) {
          result.recorded += 1;
          fresh.push(event);
        } else result.duplicates += 1;
      }
      let current = before.status;
      for (const event of fresh) {
        for (const step of pathTowards(current, event.status)) {
          try {
            order.updateShipment(target.shipmentId, { status: step }, now);
          } catch (error) {
            // e.g. a shipment without a carrier name cannot be "posted": keep the event on the timeline, leave the status
            if (error instanceof BusinessRuleError) break;
            throw error;
          }
          current = step;
        }
      }
      if (result.recorded > 0) {
        await this.audit.record({
          tenantId: target.tenantId,
          storeId: target.storeId,
          action: AUDIT_ACTIONS.shipmentEventsReceived,
          entityType: 'shipment_event',
          entityId: target.shipmentId,
          summary: `${result.recorded} carrier event(s) recorded for a shipment (${source})`,
          changes: { shipmentId: target.shipmentId, source, recorded: result.recorded, duplicates: result.duplicates },
          actor: { type: source.startsWith('webhook:') ? 'webhook' : 'system', id: source, label: null },
        });
      }
      if (current === before.status) return null;
      await this.orders.save(order);
      const after = order.toSnapshot();
      const descriptions = new Map(after.items.map((item) => [item.id, item.description]));
      const shipment = after.shipments.find((candidate) => candidate.id === target.shipmentId)!;
      return {
        previousStatus: before.status,
        shipment,
        items: shipment.items.map((item) => ({ description: descriptions.get(item.orderItemId) ?? 'Item do pedido', quantity: item.quantity })),
      };
    });
    if (change) {
      result.statusChanges = 1;
      try {
        this.notifier.shipmentStatusChanged({ tenantId: target.tenantId, orderId: target.orderId, ...change });
      } catch {
        // the shipment is already saved; the notifier logs its own failures
      }
    }
    return result;
  }
}
