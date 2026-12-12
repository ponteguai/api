import type { EmailSender } from '../../../shared/application/email-sender.port';
import type { TenantTransactionRunner } from '../../../shared/application/tenant-transaction-runner.port';
import { renderAnnouncement, type RenderedEmail } from '../../../shared/domain/email-templates';
import { describeDeliveryError, MAX_DELIVERY_ATTEMPTS, type ClaimedDelivery } from '../domain/announcement';
import type { AnnouncementRepository, DeliveryOutcome } from './ports';

export interface AnnouncementDispatcherDeps {
  runner: TenantTransactionRunner;
  repository: AnnouncementRepository;
  sender: EmailSender;
  log: (message: string, error?: unknown) => void;
  /** E-mails sent per batch, one after the other. */
  batchSize: number;
  /** Pause between two batches, to stay under the providers' rate limits. */
  batchPauseMs: number;
  /** How long a claimed delivery stays reserved; a crashed process's claims expire after this. Must exceed one batch. */
  claimMs: number;
  /** Safety net when nobody wakes the loop up (a restart, another replica that started a send, retries that came due). */
  pollMs: number;
  /** Wait before trying an address again after a failed attempt. */
  retryDelayMs: number;
  clock?: () => Date;
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  });

/**
 * Sends the pending deliveries of announcements being sent, in small batches with a pause in between.
 * - resumable: the deliveries are rows; after a restart the loop (started at boot) picks up whatever is still pending;
 * - never twice on purpose: one row per address and a sent row is never claimed again. A crash between handing the
 *   e-mail to the provider and recording it can repeat that one address (at-least-once), nothing more;
 * - several replicas can run it: claims are taken with FOR UPDATE SKIP LOCKED and a lease.
 */
export class AnnouncementDispatcher {
  private readonly clock: () => Date;
  private readonly sleep: (ms: number) => Promise<void>;
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<number> | null = null;
  private again = false;
  private stopping = false;

  constructor(private readonly deps: AnnouncementDispatcherDeps) {
    this.clock = deps.clock ?? (() => new Date());
    this.sleep = deps.sleep ?? defaultSleep;
  }

  /** Starts polling, and runs a first round right away (resumes a send interrupted by a restart). */
  start(): void {
    if (this.timer || this.stopping || this.deps.pollMs <= 0) return;
    this.timer = setInterval(() => this.wake(), this.deps.pollMs + Math.floor(Math.random() * Math.min(this.deps.pollMs / 10, 5_000)));
    this.timer.unref();
    this.wake();
  }

  /** Runs a round now (or right after the current one). Never throws. */
  wake(): void {
    if (this.stopping) return;
    if (this.running) {
      this.again = true;
      return;
    }
    this.running = this.runOnce()
      .catch((error: unknown) => {
        this.deps.log('announcement dispatcher round failed; will try again', error);
        return 0;
      })
      .finally(() => {
        this.running = null;
        if (this.again && !this.stopping) {
          this.again = false;
          this.wake();
        }
      });
  }

  /** Stops claiming and waits for the batch in flight. */
  async stop(): Promise<void> {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.running;
  }

  /** Sends batches until nothing is pending (or it is stopped). Returns the number of attempts made. */
  async runOnce(): Promise<number> {
    let attempts = 0;
    await this.deps.runner.runAsSystem(() => this.deps.repository.refreshProgress(this.clock()));
    while (!this.stopping) {
      const now = this.clock();
      const batch = await this.deps.runner.runAsSystem(() => this.deps.repository.claimDeliveries(this.deps.batchSize, now, new Date(now.getTime() + this.deps.claimMs)));
      if (batch.length === 0) break;
      const rendered = new Map<string, RenderedEmail>();
      for (const delivery of batch) {
        await this.deliver(delivery, rendered);
        attempts++;
      }
      const ids = [...new Set(batch.map((delivery) => delivery.announcementId))];
      await this.deps.runner.runAsSystem(() => this.deps.repository.refreshProgress(this.clock(), ids));
      if (!this.stopping) await this.sleep(this.deps.batchPauseMs);
    }
    if (attempts > 0) this.deps.log(`announcements: ${attempts} delivery attempt(s) made`);
    return attempts;
  }

  private async deliver(delivery: ClaimedDelivery, rendered: Map<string, RenderedEmail>): Promise<void> {
    let email = rendered.get(delivery.announcementId);
    if (!email) {
      email = renderAnnouncement({ subject: delivery.subject, body: delivery.body });
      rendered.set(delivery.announcementId, email);
    }
    let error: string | undefined;
    let success = false;
    try {
      const result = await this.deps.sender.send({ to: delivery.email, ...email });
      success = result.success;
      error = result.error;
    } catch (thrown) {
      error = thrown instanceof Error ? thrown.message : 'unknown error';
    }
    const attempt = delivery.attempts + 1;
    const now = this.clock();
    const outcome: DeliveryOutcome = success
      ? { status: 'sent' }
      : attempt >= MAX_DELIVERY_ATTEMPTS
        ? { status: 'failed', error: describeDeliveryError(error) }
        : { status: 'pending', error: describeDeliveryError(error), retryAt: new Date(now.getTime() + this.deps.retryDelayMs) };
    // A failure to record leaves the claim to expire: the address is attempted again later
    await this.deps.runner.runAsSystem(() => this.deps.repository.recordDelivery(delivery.id, outcome, now));
  }
}
