import { Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import type { RequestOrderReviews } from '../application/request-order-reviews';

const logger = new Logger('ReviewRequests');

/** Runs the review requests on an interval. Several replicas may run it: the ledger claim keeps every message to one send. */
export class ReviewRequestScheduler implements OnApplicationBootstrap, OnApplicationShutdown {
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly job: RequestOrderReviews | null,
    private readonly intervalMs: number,
    private readonly firstAfterMs = 45_000,
  ) {}

  onApplicationBootstrap(): void {
    this.start();
  }

  onApplicationShutdown(): void {
    this.stop();
  }

  start(): void {
    if (!this.job || this.timer) return;
    logger.log(`asking buyers to rate delivered orders every ${Math.round(this.intervalMs / 1000)} s`);
    // Jitter so replicas do not wake up together
    const jitter = () => Math.floor(Math.random() * Math.min(this.intervalMs / 10, 5_000));
    const first = setTimeout(() => {
      void this.tick();
      this.timer = setInterval(() => void this.tick(), this.intervalMs + jitter());
      this.timer.unref();
    }, this.firstAfterMs + jitter());
    first.unref();
    // `stop` clears whichever of the two is pending
    this.timer = first;
  }

  stop(): void {
    if (!this.timer) return;
    clearTimeout(this.timer);
    clearInterval(this.timer);
    this.timer = null;
  }

  /** Exposed for tests. Overlapping runs are skipped. */
  async tick(): Promise<void> {
    if (!this.job || this.running) return;
    this.running = true;
    try {
      const report = await this.job.runOnce();
      if (report.sent + report.failed + report.skipped > 0) logger.log(`review requests: ${report.sent} sent, ${report.failed} failed, ${report.skipped} skipped`);
    } catch (error) {
      logger.error(`review request run failed: ${error instanceof Error ? error.name : 'unknown error'}`);
    } finally {
      this.running = false;
    }
  }
}
