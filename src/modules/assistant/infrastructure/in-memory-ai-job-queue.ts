import type { AiJobQueue } from '../application/ports';

/**
 * Stand-in for the durable queue in unit tests of the use cases: coalesces per conversation like the real one
 * (one pending turn per conversation, however many messages arrived) and lets the test run what is pending.
 * Not durable and not used at runtime.
 */
export class InMemoryAiJobQueue implements AiJobQueue {
  /** Pending turns by conversation, with how many enqueue calls were merged into each. */
  readonly pending = new Map<string, { tenantId: string; conversationId: string; merged: number }>();

  enqueue(tenantId: string, conversationId: string): Promise<void> {
    const existing = this.pending.get(conversationId);
    if (existing) existing.merged += 1;
    else this.pending.set(conversationId, { tenantId, conversationId, merged: 1 });
    return Promise.resolve();
  }

  /** Runs and clears every pending turn (what a worker would do once the debounce delay has passed). */
  async drain(run: (tenantId: string, conversationId: string) => Promise<void>): Promise<number> {
    const jobs = [...this.pending.values()];
    this.pending.clear();
    for (const job of jobs) await run(job.tenantId, job.conversationId);
    return jobs.length;
  }
}
