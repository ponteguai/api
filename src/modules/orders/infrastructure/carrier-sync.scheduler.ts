import { Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import type { CarrierTrackingSync } from '../application/carrier-sync';

const logger = new Logger('CarrierSync');

/** Runs the carrier poller on an interval, only when some registered carrier can be polled. */
export class CarrierSyncScheduler implements OnApplicationBootstrap, OnApplicationShutdown {
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly sync: CarrierTrackingSync,
    private readonly intervalMs: number,
  ) {}

  onApplicationBootstrap(): void {
    if (this.intervalMs <= 0 || !this.sync.enabled) return;
    logger.log(`polling carriers every ${Math.round(this.intervalMs / 1000)} s`);
    // Jitter so replicas do not wake up together
    this.timer = setInterval(() => void this.tick(), this.intervalMs + Math.floor(Math.random() * Math.min(this.intervalMs / 10, 5_000)));
    this.timer.unref();
  }

  onApplicationShutdown(): void {
    if (this.timer) clearInterval(this.timer);
  }

  private async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.sync.runOnce();
    } catch (error) {
      logger.error(`carrier sync round failed: ${error instanceof Error ? error.name : 'unknown error'}`);
    } finally {
      this.running = false;
    }
  }
}
