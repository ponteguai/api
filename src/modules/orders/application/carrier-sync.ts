import type { TenantTransactionRunner } from '../../../shared/application/tenant-transaction-runner.port';
import type { CarrierGateway, CarrierRegistry } from './carrier-gateway';
import type { ReadCarrierCredentials } from './carrier-credentials';
import type { RecordCarrierEvents, ShipmentEventRepository } from './shipment-events';

export interface CarrierSyncReport {
  polled: number;
  recorded: number;
  statusChanges: number;
  failures: number;
  skippedWithoutCredentials: number;
}

export interface CarrierSyncOptions {
  runner: TenantTransactionRunner;
  registry: CarrierRegistry;
  events: ShipmentEventRepository;
  credentials: ReadCarrierCredentials;
  record: RecordCarrierEvents;
  /** A shipment is polled at most once per this interval, however many instances run. */
  staleAfterMs: number;
  batchSize: number;
  log: (message: string) => void;
  clock?: () => Date;
}

/**
 * Optional poller for carriers whose gateway implements `fetchTrackingEvents`: with none registered (today) `runOnce` does nothing.
 * Instances cooperate through an atomic claim per shipment, so a parcel is never polled twice in the same interval.
 */
export class CarrierTrackingSync {
  constructor(private readonly options: CarrierSyncOptions) {}

  get enabled(): boolean {
    return this.options.registry.pollable().length > 0;
  }

  async runOnce(): Promise<CarrierSyncReport> {
    const report: CarrierSyncReport = { polled: 0, recorded: 0, statusChanges: 0, failures: 0, skippedWithoutCredentials: 0 };
    for (const gateway of this.options.registry.pollable()) await this.syncCarrier(gateway, report);
    return report;
  }

  private async syncCarrier(gateway: CarrierGateway, report: CarrierSyncReport): Promise<void> {
    const { runner, events, credentials, record } = this.options;
    const now = (this.options.clock ?? (() => new Date()))();
    const staleBefore = new Date(now.getTime() - this.options.staleAfterMs);
    const due = await runner.runAsSystem(() => events.findDueForSync(gateway.code, staleBefore, this.options.batchSize));
    for (const target of due) {
      const claimed = await runner.run(target.tenantId, () => events.claimForSync(target.shipmentId, staleBefore, now));
      if (!claimed) continue;
      try {
        const secrets = await credentials.execute(target.tenantId, target.storeId, gateway.code);
        if (!secrets) {
          report.skippedWithoutCredentials += 1;
          continue;
        }
        const fetched = await gateway.fetchTrackingEvents!(target.trackingCode, secrets);
        report.polled += 1;
        const result = await record.executeFor(target, gateway.code, fetched);
        report.recorded += result.recorded;
        report.statusChanges += result.statusChanges;
      } catch (error) {
        report.failures += 1;
        // The carrier's message may carry the tracking code or the customer: log the class only
        this.options.log(`carrier sync failed for ${gateway.code}: ${error instanceof Error ? error.name : 'unknown error'}`);
      }
    }
  }
}
