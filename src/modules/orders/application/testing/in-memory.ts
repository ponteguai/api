import type { TenantTransactionRunner } from '../../../../shared/application/tenant-transaction-runner.port';
import { Order } from '../../domain/order';
import type { OrderListFilter, OrderRepository, OrderSummary } from '../ports';
import type { ShipmentEventRecord, ShipmentEventRepository, ShipmentLocator } from '../shipment-events';

export const passThroughRunner: TenantTransactionRunner = {
  run: (_tenantId, work) => work(),
  runAsUser: (_userId, work) => work(),
  runAsSystem: (work) => work(),
};

export class InMemoryOrders implements OrderRepository {
  readonly orders = new Map<string, Order>();
  insert(order: Order) {
    this.orders.set(order.id, order);
    return Promise.resolve();
  }
  findById(id: string) {
    const order = this.orders.get(id);
    return Promise.resolve(order ? Order.rehydrate(order.toSnapshot()) : null);
  }
  save(order: Order) {
    this.orders.set(order.id, Order.rehydrate(order.toSnapshot()));
    return Promise.resolve();
  }
  list(_filter: OrderListFilter): Promise<OrderSummary[]> {
    return Promise.resolve([]);
  }
  count() {
    return Promise.resolve(0);
  }
  findParties() {
    return Promise.resolve({ customer: null, store: null });
  }
  listByCustomer() {
    return Promise.resolve([]);
  }
}

export class InMemoryShipmentEvents implements ShipmentEventRepository {
  readonly rows: ShipmentEventRecord[] = [];
  /** Tracking code -> locator, for the webhook lookup. */
  readonly locators = new Map<string, ShipmentLocator[]>();
  claimed = new Set<string>();

  insert(event: ShipmentEventRecord) {
    if (event.externalId && this.rows.some((row) => row.shipmentId === event.shipmentId && row.externalId === event.externalId)) return Promise.resolve(false);
    this.rows.push(event);
    return Promise.resolve(true);
  }
  listForShipment(shipmentId: string) {
    return Promise.resolve(this.rows.filter((row) => row.shipmentId === shipmentId).sort((a, b) => b.occurredAt.getTime() - a.occurredAt.getTime()));
  }
  listForOrder() {
    return Promise.resolve([...this.rows]);
  }
  findShipmentsByTracking(carrierCode: string, trackingCode: string) {
    return Promise.resolve(this.locators.get(`${carrierCode}:${trackingCode}`) ?? []);
  }
  findDueForSync(carrierCode: string) {
    return Promise.resolve([...this.locators.entries()].filter(([key]) => key.startsWith(`${carrierCode}:`)).flatMap(([, value]) => value));
  }
  claimForSync(shipmentId: string) {
    if (this.claimed.has(shipmentId)) return Promise.resolve(false);
    this.claimed.add(shipmentId);
    return Promise.resolve(true);
  }
}
