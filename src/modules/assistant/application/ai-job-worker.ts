import type { StaffAlerts } from '../../../shared/application/staff-alerts.port';
import type { TenantTransactionRunner } from '../../../shared/application/tenant-transaction-runner.port';
import { describeJobError, isRateLimitError, RATE_LIMIT_RETRY_MS, retryDelayMs, type AiJob, type FailureOutcome } from '../domain/ai-job';
import type { AiJobRepository } from './ports';

export interface AiJobWorkerDeps {
  runner: TenantTransactionRunner;
  jobs: AiJobRepository;
  /** One agent turn. Must be safe to repeat: it re-reads the conversation and does nothing if it was already answered. */
  runTurn: (tenantId: string, conversationId: string) => Promise<void>;
  /** Called once when a job gives up for good (e.g. tells the customer a person will answer). Failures are only logged. */
  onDead?: (tenantId: string, conversationId: string) => Promise<void>;
  alerts?: StaffAlerts;
  log: (message: string, error?: unknown) => void;
  /** Identifies this process in `locked_by` (unique per process). */
  workerId: string;
  concurrency: number;
  pollMs: number;
  /** A running job whose lock is older than this is considered abandoned. The worker refreshes it while it runs. */
  lockTimeoutMs: number;
  backoffBaseMs: number;
  backoffMaxMs: number;
  clock?: () => Date;
  random?: () => number;
  /** Observability hook: called after every finished attempt. */
  onAttempt?: (result: { outcome: 'done' | FailureOutcome; durationMs: number }) => void;
  /** Dedicate this worker to some tenants (default: all). Mostly useful for tests that share a database. */
  onlyTenantIds?: readonly string[];
}

const PURGE_EVERY_MS = 60 * 60_000;
const DONE_RETENTION_MS = 7 * 24 * 60 * 60_000;
const DEAD_RETENTION_MS = 30 * 24 * 60 * 60_000;
const LOOP_ERROR_LOG_EVERY_MS = 30_000;

/**
 * Pulls due AI jobs from the database and runs them with bounded concurrency.
 * - several workers (processes) can run at once: jobs are claimed with FOR UPDATE SKIP LOCKED;
 * - a failed attempt is retried with exponential backoff and jitter; after `maxAttempts` the job is `dead` and the
 *   store's staff are alerted once;
 * - a worker that crashed leaves a `running` job behind: once its lock is stale another worker recovers it;
 * - `stop()` stops claiming and waits for the jobs in flight.
 * Delivery is at-least-once: a crash between sending the reply and recording it can repeat a turn.
 */
export class AiJobWorker {
  private readonly active = new Set<Promise<void>>();
  private readonly clock: () => Date;
  private readonly random: () => number;
  private stopping = false;
  private loop: Promise<void> | null = null;
  private wake = new AbortController();
  private lastMaintenance = 0;
  private lastPurge = 0;
  private lastLoopError = 0;

  constructor(private readonly deps: AiJobWorkerDeps) {
    this.clock = deps.clock ?? (() => new Date());
    this.random = deps.random ?? Math.random;
  }

  /** Jobs being processed right now. */
  get inFlight(): number {
    return this.active.size;
  }

  start(): void {
    if (this.loop || this.stopping || this.deps.concurrency < 1) return;
    this.loop = this.run();
  }

  /** Stops claiming new jobs and resolves when the jobs already running have finished. */
  async stop(): Promise<void> {
    this.stopping = true;
    this.wake.abort();
    await this.loop;
    while (this.active.size > 0) await Promise.allSettled([...this.active]);
  }

  /** One pass without the loop: recovers stale jobs, claims what fits and waits for it to finish. Returns jobs claimed. */
  async runOnce(): Promise<number> {
    await this.recoverStale();
    const claimed = await this.claimAndStart();
    while (this.active.size > 0) await Promise.allSettled([...this.active]);
    return claimed;
  }

  private async run(): Promise<void> {
    while (!this.stopping) {
      let filled = false;
      try {
        await this.maintenance();
        const free = this.deps.concurrency - this.active.size;
        const claimed = free > 0 ? await this.claimAndStart() : 0;
        filled = claimed > 0 && claimed === free;
      } catch (error) {
        this.logLoopError(error);
      }
      // A full batch means there is probably more work; otherwise wait (with jitter, so workers do not poll in lockstep)
      if (!filled || this.active.size >= this.deps.concurrency) await this.pause();
    }
  }

  private async claimAndStart(): Promise<number> {
    const free = this.deps.concurrency - this.active.size;
    if (free < 1 || this.stopping) return 0;
    const now = this.clock();
    const jobs = await this.deps.runner.runAsSystem(() => this.deps.jobs.claim(this.deps.workerId, free, now, this.deps.onlyTenantIds));
    for (const job of jobs) {
      const running = this.process(job).finally(() => this.active.delete(running));
      this.active.add(running);
    }
    return jobs.length;
  }

  private async maintenance(): Promise<void> {
    const now = this.clock().getTime();
    if (now - this.lastMaintenance >= Math.max(1_000, this.deps.lockTimeoutMs / 4)) {
      this.lastMaintenance = now;
      await this.recoverStale();
    }
    if (now - this.lastPurge >= PURGE_EVERY_MS) {
      this.lastPurge = now;
      const removed = await this.deps.runner.runAsSystem(() =>
        this.deps.jobs.purge(new Date(now - DONE_RETENTION_MS), new Date(now - DEAD_RETENTION_MS)),
      );
      if (removed > 0) this.deps.log(`purged ${removed} old AI job(s)`);
    }
  }

  private async recoverStale(): Promise<void> {
    const now = this.clock();
    const staleBefore = new Date(now.getTime() - this.deps.lockTimeoutMs);
    const recovered = await this.deps.runner.runAsSystem(() =>
      this.deps.jobs.recoverStale(
        staleBefore,
        now,
        (attempts) => new Date(now.getTime() + retryDelayMs(attempts, this.deps.backoffBaseMs, this.deps.backoffMaxMs, this.random)),
        this.deps.onlyTenantIds,
      ),
    );
    for (const job of recovered) {
      this.deps.log(`recovered an AI job abandoned by a crashed worker (${job.outcome}, attempt ${job.attempts})`);
      if (job.outcome === 'dead') this.alertDead(job.tenantId, job.conversationId, job.attempts);
    }
  }

  private async process(job: AiJob): Promise<void> {
    const started = Date.now();
    const heartbeat = setInterval(() => void this.beat(job), Math.max(500, Math.floor(this.deps.lockTimeoutMs / 3)));
    heartbeat.unref();
    try {
      let failure: unknown;
      let failed = false;
      try {
        await this.deps.runTurn(job.tenantId, job.conversationId);
      } catch (error) {
        failed = true;
        failure = error;
      }
      const outcome = failed ? await this.recordFailure(job, failure) : await this.recordSuccess(job);
      this.deps.onAttempt?.({ outcome, durationMs: Date.now() - started });
    } catch (error) {
      // Could not even record the result (database down): the lock goes stale and recovery picks the job up
      this.deps.log('could not record the result of an AI job', error);
    } finally {
      clearInterval(heartbeat);
    }
  }

  private async recordSuccess(job: AiJob): Promise<'done' | 'lost'> {
    const owned = await this.deps.runner.run(job.tenantId, () => this.deps.jobs.complete(job, this.clock()));
    if (!owned) this.deps.log('an AI job finished after its lock was taken over; another worker may repeat it');
    return owned ? 'done' : 'lost';
  }

  private async recordFailure(job: AiJob, error: unknown): Promise<FailureOutcome> {
    const now = this.clock();
    const backoff = retryDelayMs(job.attempts, this.deps.backoffBaseMs, this.deps.backoffMaxMs, this.random);
    const delay = isRateLimitError(error) ? Math.max(backoff, RATE_LIMIT_RETRY_MS + Math.round(this.random() * 10_000)) : backoff;
    const retryAt = job.attempts < job.maxAttempts ? new Date(now.getTime() + delay) : null;
    const outcome = await this.deps.runner.run(job.tenantId, () => this.deps.jobs.fail(job, describeJobError(error), retryAt, now));
    this.deps.log(`AI turn failed (attempt ${job.attempts}/${job.maxAttempts}, ${outcome})`, error);
    if (outcome === 'dead') this.alertDead(job.tenantId, job.conversationId, job.attempts);
    return outcome;
  }

  private async beat(job: AiJob): Promise<void> {
    try {
      const owned = await this.deps.runner.run(job.tenantId, () => this.deps.jobs.heartbeat(job, this.clock()));
      if (!owned) this.deps.log('lost the lock of a running AI job');
    } catch (error) {
      this.deps.log('could not refresh the lock of a running AI job', error);
    }
  }

  // Transition to dead happens exactly once per job, so this alerts (and answers the customer) once
  private alertDead(tenantId: string, conversationId: string, attempts: number): void {
    void this.deps.alerts?.notify(tenantId, {
      title: 'Resposta automática não concluída',
      lines: [`O agente não conseguiu responder a conversa ${conversationId.slice(0, 8)} após ${attempts} tentativas.`, 'Um atendente precisa responder ao cliente.'],
      actionPath: '/conversations',
      actionLabel: 'Abrir conversas',
    });
    if (this.deps.onDead) {
      this.deps.onDead(tenantId, conversationId).catch((error: unknown) => this.deps.log('could not hand over a conversation after its AI job died', error));
    }
  }

  private pause(): Promise<void> {
    const delay = Math.round(this.deps.pollMs * (0.5 + this.random()));
    return new Promise((resolve) => {
      if (this.stopping) return resolve();
      const timer = setTimeout(resolve, delay);
      this.wake.signal.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
    });
  }

  private logLoopError(error: unknown): void {
    const now = Date.now();
    if (now - this.lastLoopError < LOOP_ERROR_LOG_EVERY_MS) return;
    this.lastLoopError = now;
    this.deps.log('AI worker could not reach the queue; will keep trying', error);
  }
}
