import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BusinessRuleError, ConflictError, GatewayError, NotFoundError, ValidationError } from '../../../shared/domain/errors';
import type { AuditEntry } from '../../audit/domain/audit';
import type { AdminReader } from './admin';
import { UnsuspendTenant } from './admin';
import {
  DELETION_STEPS,
  GetTenantDeletion,
  RequestTenantDeletion,
  RunTenantDeletion,
  STALE_DELETION_MS,
  type DeletionReport,
  type DeletionStep,
  type TenantDeletion,
  type TenantDeletionRepository,
} from './tenant-deletion';

const TENANT = '11111111-1111-4111-8111-111111111111';
const ADMIN = 'user_admin_1';

/** Tracks the scope each repository call runs in, like the real runner's transaction scopes. */
class ScopedRunner {
  scope: string | null = null;

  private async within<T>(scope: string, work: () => Promise<T>): Promise<T> {
    if (this.scope !== null) throw new Error(`nested scope ${scope} inside ${this.scope}`);
    this.scope = scope;
    try {
      return await work();
    } finally {
      this.scope = null;
    }
  }

  run = <T>(tenantId: string, work: () => Promise<T>) => this.within(`tenant:${tenantId}`, work);
  runAsUser = <T>(userId: string, work: () => Promise<T>) => this.within(`user:${userId}`, work);
  runAsSystem = <T>(work: () => Promise<T>) => this.within('system', work);
}

class World {
  clock = new Date('2026-12-11T12:00:00Z');
  runner = new ScopedRunner();
  tenants = new Map<string, { name: string; status: 'active' | 'suspended' }>([[TENANT, { name: 'Loja da Maria', status: 'suspended' }]]);
  deletionRows = new Map<string, TenantDeletion>();
  channels = ['pg-instance-1', 'pg-instance-2'];
  domains = [{ hostname: 'loja.example.com', providerId: 'loja.example.com' }];
  secrets = 3;
  rows = 42;
  auditRows = 7;
  calls: string[] = [];
  audit: AuditEntry[] = [];
  logs: string[] = [];
  failures: Partial<Record<string, Error>> = {};
  scheduled: (() => Promise<unknown>)[] = [];

  private expect(scope: 'system' | 'tenant') {
    const wanted = scope === 'system' ? 'system' : `tenant:${TENANT}`;
    assert.equal(this.runner.scope, wanted, `expected the ${scope} scope`);
  }

  private maybeFail(name: string) {
    const failure = this.failures[name];
    if (failure) throw failure;
  }

  deletions: TenantDeletionRepository = {
    find: async (id) => {
      this.expect('system');
      const row = this.deletionRows.get(id);
      return row ? { ...row, completedSteps: [...row.completedSteps], report: { ...row.report } } : null;
    },
    findForUpdate: async (id) => this.deletions.find(id),
    tenant: async (id) => {
      this.expect('system');
      return this.tenants.get(id) ?? null;
    },
    insert: async (deletion) => {
      this.expect('system');
      this.deletionRows.set(deletion.tenantId, { ...deletion });
    },
    resume: async (id, now) => {
      this.expect('system');
      const row = this.deletionRows.get(id)!;
      Object.assign(row, { status: 'running', attempts: row.attempts + 1, lastError: null, updatedAt: now });
      return { ...row };
    },
    stepDone: async (id, step: DeletionStep, report: DeletionReport, now) => {
      this.expect('system');
      const row = this.deletionRows.get(id)!;
      if (!row.completedSteps.includes(step)) row.completedSteps.push(step);
      Object.assign(row.report, report);
      row.updatedAt = now;
    },
    failed: async (id, error, now) => {
      this.expect('system');
      Object.assign(this.deletionRows.get(id)!, { status: 'failed', lastError: error, updatedAt: now });
    },
    completed: async (id, now) => {
      this.expect('system');
      Object.assign(this.deletionRows.get(id)!, { status: 'completed', completedAt: now, updatedAt: now });
    },
    channelInstances: async () => {
      this.expect('tenant');
      return [...this.channels];
    },
    customDomains: async () => {
      this.expect('tenant');
      return [...this.domains];
    },
    eraseSecrets: async () => {
      this.expect('tenant');
      this.calls.push('secrets');
      const erased = this.secrets;
      this.secrets = 0;
      return erased;
    },
    eraseData: async (id) => {
      this.expect('tenant');
      this.maybeFail('data');
      this.calls.push('data');
      this.tenants.delete(id);
      const erased = { rows: this.rows, auditEntries: this.auditRows };
      this.rows = 0;
      this.auditRows = 0;
      return erased;
    },
  };

  billing = {
    closeForDeletion: async (id: string) => {
      assert.equal(this.runner.scope, null, 'billing opens its own tenant transaction');
      assert.equal(id, TENANT);
      this.maybeFail('billing');
      this.calls.push('billing');
      return 'canceled' as const;
    },
  };

  whatsapp = {
    deleteInstance: async (name: string) => {
      this.maybeFail('whatsapp');
      this.calls.push(`whatsapp:${name}`);
    },
  };

  domainProvider = {
    remove: async (domain: { hostname: string }) => {
      this.maybeFail('domains');
      this.calls.push(`domain:${domain.hostname}`);
      return 'removed' as const;
    },
  };

  storage = {
    deleteTenantObjects: async (id: string) => {
      assert.equal(id, TENANT);
      this.maybeFail('storage');
      this.calls.push('storage');
      return 5;
    },
  };

  auditLogger = {
    record: async (entry: AuditEntry) => {
      assert.equal(this.runner.scope, 'system', 'platform-level entries are written in the system scope');
      this.audit.push(entry);
    },
    recordDetached: async () => undefined,
  };

  runDeletion = new RunTenantDeletion({
    runner: this.runner,
    deletions: this.deletions,
    billing: this.billing,
    whatsapp: this.whatsapp,
    domains: this.domainProvider,
    storage: this.storage,
    audit: this.auditLogger,
    log: (message) => this.logs.push(message),
    now: () => this.clock,
  });

  request = new RequestTenantDeletion(this.runner, this.deletions, this.runDeletion, {
    audit: this.auditLogger,
    now: () => this.clock,
    schedule: (work) => this.scheduled.push(work),
  });

  /** Runs what the request scheduled in the background. */
  async drain() {
    const work = this.scheduled.splice(0);
    for (const job of work) await job();
  }

  row() {
    return this.deletionRows.get(TENANT)!;
  }
}

describe('tenant deletion: preconditions', () => {
  it('refuses an invalid id, an unknown tenant, an active tenant and a wrong confirmation name, starting nothing', async () => {
    const world = new World();
    await assert.rejects(world.request.execute('nope', ADMIN, { confirmName: 'Loja da Maria' }), ValidationError);
    await assert.rejects(world.request.execute('22222222-2222-4222-8222-222222222222', ADMIN, { confirmName: 'x' }), NotFoundError);
    await assert.rejects(world.request.execute(TENANT, ADMIN, {}), ValidationError);
    await assert.rejects(world.request.execute(TENANT, ADMIN, { confirmName: 'loja da maria' }), /does not match/);
    world.tenants.get(TENANT)!.status = 'active';
    await assert.rejects(world.request.execute(TENANT, ADMIN, { confirmName: 'Loja da Maria' }), BusinessRuleError);
    assert.deepEqual([world.deletionRows.size, world.scheduled.length, world.audit.length], [0, 0, 0]);
  });
});

describe('tenant deletion: the run', () => {
  it('answers at once with the progress, then runs every step in order and keeps only a platform-level record', async () => {
    const world = new World();
    const view = await world.request.execute(TENANT, ADMIN, { confirmName: '  Loja da Maria ' });

    assert.equal(view.status, 'running');
    assert.deepEqual(view.steps, DELETION_STEPS.map((key) => ({ key, done: false })));
    assert.equal(view.resumable, false);
    assert.equal(world.calls.length, 0, 'nothing ran inside the request');
    assert.deepEqual(world.audit.map((entry) => [entry.tenantId, entry.action, entry.entityId]), [[null, 'admin.tenant.deletion_requested', TENANT]]);

    await world.drain();

    assert.deepEqual(world.calls, ['billing', 'secrets', 'whatsapp:pg-instance-1', 'whatsapp:pg-instance-2', 'domain:loja.example.com', 'storage', 'data']);
    const row = world.row();
    assert.equal(row.status, 'completed');
    assert.deepEqual(row.completedSteps, [...DELETION_STEPS]);
    assert.deepEqual(row.report, { subscription: 'canceled', secrets: 3, whatsappInstances: 2, customDomains: 1, storageObjects: 5, rows: 42, auditEntries: 7 });
    assert.equal(row.requestedBy, ADMIN);
    assert.ok(row.completedAt);
    assert.equal(world.tenants.has(TENANT), false);
    const deleted = world.audit.at(-1)!;
    assert.deepEqual([deleted.tenantId, deleted.action, deleted.actor], [null, 'admin.tenant.deleted', { type: 'platform_admin', id: ADMIN, label: null }]);
    assert.match(deleted.summary, /Loja da Maria/);

    const status = await new GetTenantDeletion(world.runner, world.deletions, () => world.clock).execute(TENANT);
    assert.equal(status.status, 'completed');
    await assert.rejects(world.request.execute(TENANT, ADMIN, { confirmName: 'Loja da Maria' }), ConflictError);
  });

  it('stops at a failing step with a safe message, and a new request resumes from that step without repeating the others', async () => {
    const world = new World();
    world.failures.domains = new GatewayError('Vercel refused the request (HTTP 500)');
    await world.request.execute(TENANT, ADMIN, { confirmName: 'Loja da Maria' });
    await world.drain();

    let row = world.row();
    assert.equal(row.status, 'failed');
    assert.equal(row.lastError, 'domains: Vercel refused the request (HTTP 500)');
    assert.deepEqual(row.completedSteps, ['billing', 'secrets', 'whatsapp']);
    assert.equal(world.tenants.has(TENANT), true, 'the database is untouched until the last step');
    assert.equal((await new GetTenantDeletion(world.runner, world.deletions, () => world.clock).execute(TENANT)).resumable, true);

    delete world.failures.domains;
    world.calls = [];
    const resumed = await world.request.execute(TENANT, ADMIN, { confirmName: 'Loja da Maria' });
    assert.deepEqual([resumed.status, resumed.attempts, resumed.lastError], ['running', 2, null]);
    await world.drain();

    row = world.row();
    assert.equal(row.status, 'completed');
    assert.deepEqual(world.calls, ['domain:loja.example.com', 'storage', 'data']);
    assert.deepEqual(world.audit.map((entry) => entry.action), ['admin.tenant.deletion_requested', 'admin.tenant.deletion_requested', 'admin.tenant.deleted']);
  });

  it('never stores the text of an unexpected error (it may carry internals); the logs get it', async () => {
    const world = new World();
    world.failures.storage = new Error('connect ECONNREFUSED postgres://platform_app:secret@db');
    await world.request.execute(TENANT, ADMIN, { confirmName: 'Loja da Maria' });
    await world.drain();
    assert.equal(world.row().lastError, 'storage: unexpected error (see the API logs)');
    assert.equal(world.logs.length, 1);
  });

  it('a failure while erasing the data leaves the tenant and lets the deletion be resumed', async () => {
    const world = new World();
    world.failures.data = new Error('deadlock detected');
    await world.request.execute(TENANT, ADMIN, { confirmName: 'Loja da Maria' });
    await world.drain();
    assert.equal(world.row().status, 'failed');
    assert.equal(world.tenants.has(TENANT), true);
    assert.equal(world.audit.some((entry) => entry.action === 'admin.tenant.deleted'), false);
  });

  it('a repeated request while it runs returns the progress without starting a second run; an interrupted one is resumed once stale', async () => {
    const world = new World();
    await world.request.execute(TENANT, ADMIN, { confirmName: 'Loja da Maria' });
    world.scheduled = []; // the process "died" before running anything

    const again = await world.request.execute(TENANT, ADMIN, { confirmName: 'Loja da Maria' });
    assert.deepEqual([again.status, again.attempts, again.resumable, world.scheduled.length], ['running', 1, false, 0]);

    world.clock = new Date(world.clock.getTime() + STALE_DELETION_MS);
    const stale = await new GetTenantDeletion(world.runner, world.deletions, () => world.clock).execute(TENANT);
    assert.equal(stale.resumable, true);
    const resumed = await world.request.execute(TENANT, ADMIN, { confirmName: 'Loja da Maria' });
    assert.deepEqual([resumed.attempts, world.scheduled.length], [2, 1]);
    await world.drain();
    assert.equal(world.row().status, 'completed');
  });

  it('works without Stripe or storage configured, saying so in the report', async () => {
    const world = new World();
    const run = new RunTenantDeletion({ runner: world.runner, deletions: world.deletions, billing: null, whatsapp: world.whatsapp, domains: world.domainProvider, storage: null });
    await new RequestTenantDeletion(world.runner, world.deletions, run, { schedule: (work) => world.scheduled.push(work) }).execute(TENANT, ADMIN, { confirmName: 'Loja da Maria' });
    await world.drain();
    assert.equal(world.row().status, 'completed');
    assert.deepEqual([world.row().report.subscription, world.row().report.storageObjects], ['billing_not_configured', 'storage_not_configured']);
  });

  it('404s the progress of a tenant that was never deleted', async () => {
    const world = new World();
    await assert.rejects(new GetTenantDeletion(world.runner, world.deletions).execute(TENANT), NotFoundError);
  });
});

describe('tenant deletion: no way back', () => {
  it('a tenant whose deletion started can no longer be reinstated', async () => {
    const world = new World();
    await world.request.execute(TENANT, ADMIN, { confirmName: 'Loja da Maria' });
    let unsuspended = false;
    const reader = {
      tenantStatus: async () => 'suspended' as const,
      unsuspend: async () => {
        unsuspended = true;
        return true;
      },
    } as unknown as AdminReader;
    await assert.rejects(new UnsuspendTenant(world.runner, reader, undefined, world.deletions).execute(TENANT, { reason: 'engano' }), /being deleted/);
    assert.equal(unsuspended, false);
  });
});
