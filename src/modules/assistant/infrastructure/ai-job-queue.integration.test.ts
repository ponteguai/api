import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { asc, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import type { StaffAlert, StaffAlerts } from '../../../shared/application/staff-alerts.port';
import * as schema from '../../../shared/infrastructure/persistence/schema';
import { isUniqueViolation } from '../../../shared/infrastructure/persistence/pg-errors';
import { TenantDatabase } from '../../../shared/infrastructure/persistence/tenant-database';
import { CreateTenantForUser, UpsertClerkUser } from '../../identity/application/account-use-cases';
import { DrizzleMembershipRepository, DrizzleUserRepository } from '../../identity/infrastructure/drizzle-identity.repositories';
import { CreateStore } from '../../tenancy/application/use-cases';
import { DrizzleStoreRepository, DrizzleTenantRepository } from '../../tenancy/infrastructure/drizzle-repositories';
import { AiJobWorker } from '../application/ai-job-worker';
import { CreateChannel } from '../application/management-use-cases';
import type { MessagingGateway } from '../application/ports';
import type { AiJob } from '../domain/ai-job';
import { DrizzleAiJobQueue, DrizzleAiJobRepository } from './drizzle-ai-job.repository';
import { DrizzleChannelRepository, DrizzleConversationRepository } from './drizzle-assistant.repositories';

const url = process.env.TEST_DATABASE_URL;

const gateway: MessagingGateway = {
  createInstance: () => Promise.resolve({ qrBase64: null, pairingCode: null }),
  connect: () => Promise.resolve({ qrBase64: null, pairingCode: null }),
  getState: () => Promise.resolve('open'),
  sendText: () => Promise.resolve({ providerMessageId: null }),
  sendImage: () => Promise.resolve({ providerMessageId: null }),
  deleteInstance: () => Promise.resolve(),
};

describe('durable AI job queue against a migrated database', { skip: url ? false : 'TEST_DATABASE_URL is not set' }, () => {
  let pool: Pool;
  let db: TenantDatabase;
  let repo: DrizzleAiJobRepository;

  before(() => {
    pool = new Pool({ connectionString: url, max: 12 });
    db = new TenantDatabase(drizzle({ client: pool, schema }));
    repo = new DrizzleAiJobRepository(db);
  });

  after(async () => {
    await pool.end();
  });

  /** A tenant with one WhatsApp channel; `conversation()` adds contacts. */
  async function seedTenant() {
    const user = await new UpsertClerkUser(db, new DrizzleUserRepository(db)).execute({
      clerkUserId: `user_${randomUUID()}`,
      email: `queue-${randomUUID().slice(0, 8)}@example.com`,
      emailVerified: true,
      name: 'Queue Test',
    });
    const tenant = await new CreateTenantForUser(db, new DrizzleTenantRepository(db), new DrizzleMembershipRepository(db)).execute(user.id, { name: 'Queue' });
    const store = await new CreateStore(db, new DrizzleStoreRepository(db)).execute(tenant.id, { name: 'Loja', slug: `q-${randomUUID().slice(0, 8)}` });
    const { channel } = await new CreateChannel(db, new DrizzleChannelRepository(db), gateway, 'https://api.example.com').execute(tenant.id, {
      storeId: store.id,
      name: 'Vendas',
      integration: 'baileys',
    });
    const conversations = new DrizzleConversationRepository(db);
    let phone = 5_545_900_000_000 + Math.floor(Math.random() * 900_000);
    const conversation = async () => {
      phone += 1;
      return db.run(tenant.id, () =>
        conversations.upsertForContact({ tenantId: tenant.id, channelId: channel.id, contactPhone: String(phone), contactName: null, now: new Date() }),
      );
    };
    const queue = (settings: { debounceMs?: number; maxAttempts?: number; clock?: () => Date } = {}) =>
      new DrizzleAiJobQueue(db, { debounceMs: settings.debounceMs ?? 0, maxAttempts: settings.maxAttempts ?? 5, ...(settings.clock ? { clock: settings.clock } : {}) });
    const jobsOf = (conversationId?: string) =>
      db.run(tenant.id, async () => {
        const rows = await db.tx.select().from(schema.aiJobs).orderBy(asc(schema.aiJobs.createdAt), asc(schema.aiJobs.id));
        return conversationId ? rows.filter((row) => row.conversationId === conversationId) : rows;
      });
    return { tenant, conversation, queue, jobsOf };
  }

  const enqueue = (queue: DrizzleAiJobQueue, tenantId: string, conversationId: string) => db.run(tenantId, () => queue.enqueue(tenantId, conversationId));
  const claim = (workerId: string, limit: number, tenantIds: string[], now = new Date()) => db.runAsSystem(() => repo.claim(workerId, limit, now, tenantIds));

  class RecordingAlerts implements StaffAlerts {
    alerts: Array<{ tenantId: string; alert: StaffAlert }> = [];
    notify(tenantId: string, alert: StaffAlert): Promise<void> {
      this.alerts.push({ tenantId, alert });
      return Promise.resolve();
    }
  }

  const worker = (
    tenantIds: string[],
    runTurn: (tenantId: string, conversationId: string) => Promise<void>,
    extra: Partial<ConstructorParameters<typeof AiJobWorker>[0]> = {},
  ) =>
    new AiJobWorker({
      runner: db,
      jobs: repo,
      runTurn,
      log: () => undefined,
      workerId: `w-${randomUUID().slice(0, 6)}`,
      concurrency: 3,
      pollMs: 10,
      lockTimeoutMs: 300_000,
      backoffBaseMs: 1_000,
      backoffMaxMs: 60_000,
      onlyTenantIds: tenantIds,
      ...extra,
    });

  it('has RLS enabled and forced on ai_jobs, and keeps at most one queued job per conversation', async () => {
    const { rows } = await pool.query<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(`select relrowsecurity, relforcerowsecurity from pg_class where relname = 'ai_jobs'`);
    assert.deepEqual(rows[0], { relrowsecurity: true, relforcerowsecurity: true });
    const { rows: policies } = await pool.query<{ policyname: string }>(`select policyname from pg_policies where tablename = 'ai_jobs' order by 1`);
    assert.deepEqual(policies.map((policy) => policy.policyname), ['ai_jobs_system', 'tenant_isolation']);

    const t = await seedTenant();
    const c = await t.conversation();
    await db.run(t.tenant.id, () => db.tx.insert(schema.aiJobs).values({ tenantId: t.tenant.id, conversationId: c.id }));
    await assert.rejects(db.run(t.tenant.id, () => db.tx.insert(schema.aiJobs).values({ tenantId: t.tenant.id, conversationId: c.id })), isUniqueViolation);
  });

  describe('enqueue and debounce', () => {
    it('coalesces a burst of messages into one job that moves back with every message', async () => {
      const t = await seedTenant();
      const c = await t.conversation();
      let now = new Date('2026-01-01T10:00:00Z');
      const queue = t.queue({ debounceMs: 1_500, clock: () => now });

      await enqueue(queue, t.tenant.id, c.id);
      const [first] = await t.jobsOf(c.id);
      assert.equal(first!.runAfter.toISOString(), '2026-01-01T10:00:01.500Z');

      now = new Date('2026-01-01T10:00:01Z');
      await enqueue(queue, t.tenant.id, c.id);
      now = new Date('2026-01-01T10:00:02Z');
      await enqueue(queue, t.tenant.id, c.id);

      const jobs = await t.jobsOf(c.id);
      assert.equal(jobs.length, 1, 'one queued job however many messages arrived');
      assert.equal(jobs[0]!.id, first!.id);
      assert.equal(jobs[0]!.runAfter.toISOString(), '2026-01-01T10:00:03.500Z');

      assert.equal((await claim('w', 5, [t.tenant.id], new Date('2026-01-01T10:00:03Z'))).length, 0, 'still waiting for the customer to stop typing');
      assert.equal((await claim('w', 5, [t.tenant.id], new Date('2026-01-01T10:00:03.500Z'))).length, 1);
    });

    it('never postpones a job beyond the debounce cap, so a long monologue is answered', async () => {
      const t = await seedTenant();
      const c = await t.conversation();
      let now = new Date('2026-01-01T10:00:00Z');
      const queue = t.queue({ debounceMs: 30_000, clock: () => now });
      await enqueue(queue, t.tenant.id, c.id);
      for (let second = 20; second <= 200; second += 20) {
        now = new Date(Date.parse('2026-01-01T10:00:00Z') + second * 1_000);
        await enqueue(queue, t.tenant.id, c.id);
      }
      const [job] = await t.jobsOf(c.id);
      assert.equal(job!.runAfter.toISOString(), '2026-01-01T10:02:00.000Z', 'created_at + 2 minutes');
    });

    it('is written with the message: a rolled back transaction leaves no job behind', async () => {
      const t = await seedTenant();
      const c = await t.conversation();
      const queue = t.queue();
      const conversations = new DrizzleConversationRepository(db);
      await assert.rejects(
        db.run(t.tenant.id, async () => {
          await conversations.insertMessage({ id: randomUUID(), tenantId: t.tenant.id, conversationId: c.id, direction: 'in', sender: 'contact', body: 'oi', providerMessageId: 'p1', createdAt: new Date() });
          await queue.enqueue(t.tenant.id, c.id);
          throw new Error('the webhook failed after queueing');
        }),
        /webhook failed/,
      );
      assert.equal((await t.jobsOf(c.id)).length, 0);
      assert.equal((await db.run(t.tenant.id, () => conversations.listMessages(c.id, 10))).length, 0);
    });

    it('queues a new job for a message that arrives while the previous turn is running, without running them together', async () => {
      const t = await seedTenant();
      const c = await t.conversation();
      const queue = t.queue();
      await enqueue(queue, t.tenant.id, c.id);
      const [running] = await claim('w1', 1, [t.tenant.id]);
      assert.ok(running);

      await enqueue(queue, t.tenant.id, c.id);
      assert.deepEqual((await t.jobsOf(c.id)).map((job) => job.status).sort(), ['queued', 'running']);
      assert.equal((await claim('w2', 5, [t.tenant.id])).length, 0, 'the conversation is busy');

      assert.equal(await db.run(t.tenant.id, () => repo.complete(running, new Date())), true);
      const next = await claim('w2', 5, [t.tenant.id]);
      assert.equal(next.length, 1, 'the follow-up runs after the first finished');
    });
  });

  describe('claiming', () => {
    it('hands every job to exactly one of many concurrent claimers (SKIP LOCKED)', async () => {
      const t = await seedTenant();
      const queue = t.queue();
      const conversationIds: string[] = [];
      for (let i = 0; i < 24; i++) {
        const c = await t.conversation();
        conversationIds.push(c.id);
        await enqueue(queue, t.tenant.id, c.id);
      }
      const batches = await Promise.all(Array.from({ length: 8 }, (_, i) => claim(`w${i}`, 5, [t.tenant.id])));
      const claimed = batches.flat();
      assert.equal(claimed.length, 24);
      assert.equal(new Set(claimed.map((job) => job.id)).size, 24, 'no job was handed out twice');
      assert.deepEqual(new Set(claimed.map((job) => job.conversationId)), new Set(conversationIds));
      assert.ok(claimed.every((job) => job.attempts === 1));
    });

    it('two workers process a backlog without ever running the same job twice', async () => {
      const t = await seedTenant();
      const queue = t.queue();
      for (let i = 0; i < 20; i++) await enqueue(queue, t.tenant.id, (await t.conversation()).id);

      const processed: Array<{ by: string; conversationId: string }> = [];
      const make = (name: string) =>
        worker([t.tenant.id], async (_tenantId, conversationId) => {
          processed.push({ by: name, conversationId });
          await new Promise((resolve) => setTimeout(resolve, 15));
        });
      const [a, b] = [make('a'), make('b')];
      for (let round = 0; round < 10; round++) await Promise.all([a.runOnce(), b.runOnce()]);

      assert.equal(processed.length, 20);
      assert.equal(new Set(processed.map((entry) => entry.conversationId)).size, 20, 'each conversation was answered once');
      assert.deepEqual([...new Set((await t.jobsOf()).map((job) => job.status))], ['done']);
    });
  });

  describe('failures', () => {
    it('retries with growing backoff and buries the job as dead after max attempts, alerting staff exactly once', async () => {
      const t = await seedTenant();
      const c = await t.conversation();
      const alerts = new RecordingAlerts();
      let now = new Date('2026-01-01T10:00:00Z');
      await enqueue(t.queue({ maxAttempts: 3, clock: () => now }), t.tenant.id, c.id);

      let calls = 0;
      const w = worker(
        [t.tenant.id],
        () => {
          calls += 1;
          return Promise.reject(new Error('LLM exploded for +5545999990001 with key 1234567890123'));
        },
        { clock: () => now, alerts, random: () => 1, backoffBaseMs: 1_000, backoffMaxMs: 60_000 },
      );

      assert.equal(await w.runOnce(), 1);
      let [job] = await t.jobsOf(c.id);
      assert.deepEqual([job!.status, job!.attempts], ['queued', 1]);
      assert.equal(job!.runAfter.getTime() - now.getTime(), 1_000, 'first retry after the base delay');
      assert.equal(job!.lockedBy, null);
      assert.ok(!/\d{8,}/.test(job!.lastError ?? ''), 'phone numbers and long ids are scrubbed from the stored error');
      assert.match(job!.lastError ?? '', /LLM exploded/);

      assert.equal(await w.runOnce(), 0, 'not due yet: the backoff is respected');

      now = new Date(now.getTime() + 1_000);
      assert.equal(await w.runOnce(), 1);
      [job] = await t.jobsOf(c.id);
      assert.deepEqual([job!.status, job!.attempts], ['queued', 2]);
      assert.equal(job!.runAfter.getTime() - now.getTime(), 2_000, 'the delay doubles');

      now = new Date(now.getTime() + 2_000);
      assert.equal(await w.runOnce(), 1);
      [job] = await t.jobsOf(c.id);
      assert.deepEqual([job!.status, job!.attempts], ['dead', 3]);
      assert.equal(calls, 3);
      assert.equal(alerts.alerts.length, 1, 'staff are alerted once, when the job dies');
      assert.equal(alerts.alerts[0]!.tenantId, t.tenant.id);
      assert.equal(alerts.alerts[0]!.alert.actionPath, '/conversations');

      now = new Date(now.getTime() + 3_600_000);
      assert.equal(await w.runOnce(), 0, 'a dead job is never picked up again');
      assert.equal(alerts.alerts.length, 1);
    });

    it('yields to a newer message instead of retrying a stale turn (status failed)', async () => {
      const t = await seedTenant();
      const c = await t.conversation();
      const queue = t.queue();
      await enqueue(queue, t.tenant.id, c.id);
      const [running] = await claim('w1', 1, [t.tenant.id]);
      await enqueue(queue, t.tenant.id, c.id); // the customer wrote again while the turn was running

      const outcome = await db.run(t.tenant.id, () => repo.fail(running!, 'boom', new Date(Date.now() + 1_000), new Date()));
      assert.equal(outcome, 'superseded');
      assert.deepEqual((await t.jobsOf(c.id)).map((job) => job.status).sort(), ['failed', 'queued']);
    });

    it('a job that finished successfully on a retry ends done', async () => {
      const t = await seedTenant();
      const c = await t.conversation();
      let now = new Date('2026-01-01T10:00:00Z');
      await enqueue(t.queue({ clock: () => now }), t.tenant.id, c.id);
      let attempt = 0;
      const w = worker([t.tenant.id], () => (++attempt === 1 ? Promise.reject(new Error('flaky')) : Promise.resolve()), { clock: () => now, random: () => 0 });
      await w.runOnce();
      now = new Date(now.getTime() + 60_000);
      await w.runOnce();
      const [job] = await t.jobsOf(c.id);
      assert.deepEqual([job!.status, job!.attempts, job!.lockedBy], ['done', 2, null]);
    });
  });

  describe('crashed workers', () => {
    it('recovers a job whose worker vanished and runs it elsewhere', async () => {
      const t = await seedTenant();
      const c = await t.conversation();
      await enqueue(t.queue({ clock: () => new Date('2026-01-01T09:59:00Z') }), t.tenant.id, c.id);
      const [abandoned] = await claim('crashed-worker', 1, [t.tenant.id], new Date('2026-01-01T10:00:00Z'));
      assert.ok(abandoned);

      const processed: string[] = [];
      const now = new Date('2026-01-01T10:10:00Z'); // ten minutes later; the lock timeout is five
      const rescuer = worker([t.tenant.id], (_tenantId, conversationId) => Promise.resolve(void processed.push(conversationId)), { clock: () => now, random: () => 0, lockTimeoutMs: 300_000 });

      assert.equal(await rescuer.runOnce(), 0, 'recovered jobs wait for their backoff');
      let [job] = await t.jobsOf(c.id);
      assert.deepEqual([job!.status, job!.attempts, job!.lockedBy], ['queued', 1, null]);

      const later = new Date(now.getTime() + 5_000);
      const second = worker([t.tenant.id], (_tenantId, conversationId) => Promise.resolve(void processed.push(conversationId)), { clock: () => later });
      assert.equal(await second.runOnce(), 1);
      assert.deepEqual(processed, [c.id]);
      [job] = await t.jobsOf(c.id);
      assert.deepEqual([job!.status, job!.attempts], ['done', 2]);

      // the original worker finally comes back: its lock is gone, so it cannot overwrite anything
      assert.equal(await db.run(t.tenant.id, () => repo.complete(abandoned, new Date())), false);
      assert.equal(await db.run(t.tenant.id, () => repo.heartbeat(abandoned, new Date())), false);
    });

    it('does not touch a job whose lock is still fresh', async () => {
      const t = await seedTenant();
      const c = await t.conversation();
      await enqueue(t.queue(), t.tenant.id, c.id);
      const now = new Date();
      const [running] = await claim('alive', 1, [t.tenant.id], now);
      const recovered = await db.runAsSystem(() => repo.recoverStale(new Date(now.getTime() - 300_000), now, () => now, [t.tenant.id]));
      assert.deepEqual(recovered, []);
      assert.equal(await db.run(t.tenant.id, () => repo.heartbeat(running!, new Date(now.getTime() + 60_000))), true, 'a heartbeat refreshes the lock');
      assert.equal((await t.jobsOf(c.id))[0]!.status, 'running');
    });

    it('buries a job that keeps killing its worker once it ran out of attempts', async () => {
      const t = await seedTenant();
      const c = await t.conversation();
      const alerts = new RecordingAlerts();
      let now = new Date('2026-01-01T10:00:00Z');
      await enqueue(t.queue({ maxAttempts: 2, clock: () => now }), t.tenant.id, c.id);
      const w = worker([t.tenant.id], () => Promise.resolve(), { clock: () => now, alerts, random: () => 0, lockTimeoutMs: 60_000 });

      const [first] = await claim('doomed-1', 1, [t.tenant.id], now);
      assert.equal(first!.attempts, 1);
      now = new Date(now.getTime() + 120_000); // its lock goes stale
      assert.equal(await w.runOnce(), 0);
      assert.equal((await t.jobsOf(c.id))[0]!.status, 'queued', 'one attempt left: retried later');

      now = new Date(now.getTime() + 5_000);
      const [second] = await claim('doomed-2', 1, [t.tenant.id], now);
      assert.equal(second!.attempts, 2);
      now = new Date(now.getTime() + 120_000);
      assert.equal(await w.runOnce(), 0);

      const [final] = await t.jobsOf(c.id);
      assert.equal(final!.status, 'dead');
      assert.equal(alerts.alerts.length, 1);
      assert.match(final!.lastError ?? '', /stopped responding/);
    });
  });

  describe('shutdown', () => {
    it('stops claiming but lets the job in flight finish', async () => {
      const t = await seedTenant();
      const queue = t.queue();
      const [c1, c2] = [await t.conversation(), await t.conversation()];
      await enqueue(queue, t.tenant.id, c1.id);

      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const started: string[] = [];
      const w = worker(
        [t.tenant.id],
        async (_tenantId, conversationId) => {
          started.push(conversationId);
          await gate;
        },
        { concurrency: 1, pollMs: 20 },
      );
      w.start();
      for (let i = 0; i < 100 && started.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 20));
      assert.deepEqual(started, [c1.id]);
      assert.equal(w.inFlight, 1);

      let stopped = false;
      const stopping = w.stop().then(() => (stopped = true));
      await enqueue(queue, t.tenant.id, c2.id); // arrives during shutdown
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(stopped, false, 'stop() waits for the running job');

      release();
      await stopping;
      assert.equal((await t.jobsOf(c1.id))[0]!.status, 'done');
      assert.equal((await t.jobsOf(c2.id))[0]!.status, 'queued', 'nothing new was claimed after stop');
      assert.deepEqual(started, [c1.id]);
    });

    it('a started worker answers jobs on its own', async () => {
      const t = await seedTenant();
      const c = await t.conversation();
      await enqueue(t.queue(), t.tenant.id, c.id);
      const done: string[] = [];
      const w = worker([t.tenant.id], (_tenantId, conversationId) => Promise.resolve(void done.push(conversationId)), { pollMs: 20 });
      w.start();
      for (let i = 0; i < 100 && done.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 20));
      await w.stop();
      assert.deepEqual(done, [c.id]);
    });
  });

  describe('isolation and housekeeping', () => {
    it('keeps tenants apart: nobody reads, writes or finishes another tenant\'s jobs', async () => {
      const [a, b] = [await seedTenant(), await seedTenant()];
      const cb = await b.conversation();
      await enqueue(b.queue(), b.tenant.id, cb.id);
      const [jobOfB] = await b.jobsOf(cb.id);

      assert.equal((await a.jobsOf()).length, 0);
      assert.equal((await db.run(a.tenant.id, () => db.tx.select().from(schema.aiJobs).where(eq(schema.aiJobs.id, jobOfB!.id)))).length, 0);
      assert.equal((await db.run(a.tenant.id, () => db.tx.update(schema.aiJobs).set({ status: 'dead' }).where(eq(schema.aiJobs.id, jobOfB!.id)).returning())).length, 0);
      await assert.rejects(db.run(a.tenant.id, () => db.tx.insert(schema.aiJobs).values({ tenantId: b.tenant.id, conversationId: cb.id })));
      assert.equal((await pool.query('select count(*)::int as n from ai_jobs')).rows[0].n, 0, 'no scope, no rows');

      const [claimed] = await claim('w', 1, [b.tenant.id]);
      const asA: AiJob = { ...claimed!, tenantId: a.tenant.id };
      assert.equal(await db.run(a.tenant.id, () => repo.complete(asA, new Date())), false, 'tenant A cannot complete B\'s job');
      assert.equal((await b.jobsOf(cb.id))[0]!.status, 'running');
    });

    it('reports queue depth and age by status, and purges old finished jobs', async () => {
      const t = await seedTenant();
      const [c1, c2, c3] = [await t.conversation(), await t.conversation(), await t.conversation()];
      const now = new Date('2026-01-01T10:00:00Z');
      const queue = t.queue({ clock: () => new Date(now.getTime() - 90_000) });
      for (const c of [c1, c2, c3]) await enqueue(queue, t.tenant.id, c.id);
      const [running] = await claim('w', 1, [t.tenant.id], now);
      await db.run(t.tenant.id, () => repo.complete(running!, now));

      const stats = await db.runAsSystem(() => repo.stats(now));
      const queued = stats.find((entry) => entry.status === 'queued')!;
      assert.ok(queued.count >= 2);
      assert.ok(queued.oldestAgeSeconds !== null && queued.oldestAgeSeconds >= 90);
      assert.ok(stats.find((entry) => entry.status === 'done')!.count >= 1);

      // old finished jobs go, recent ones and queued ones stay
      await db.run(t.tenant.id, () => db.tx.update(schema.aiJobs).set({ updatedAt: new Date('2025-01-01T00:00:00Z') }).where(eq(schema.aiJobs.id, running!.id)));
      const removed = await db.runAsSystem(() => repo.purge(new Date('2025-12-25T00:00:00Z'), new Date('2025-12-01T00:00:00Z')));
      assert.ok(removed >= 1);
      const left = await t.jobsOf();
      assert.equal(left.filter((job) => job.status === 'done').length, 0);
      assert.equal(left.filter((job) => job.status === 'queued').length, 2);
    });
  });
});
