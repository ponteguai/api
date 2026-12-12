import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ConflictError, NotFoundError, ValidationError } from '../../../shared/domain/errors';
import type { AuditEntry } from '../../audit/domain/audit';
import type { PlanGrantRepository } from '../../billing/application/ports';
import type { PlanGrant } from '../../billing/domain/plan-grant';
import { testCatalog } from '../../billing/infrastructure/testing/in-memory-plans';
import type { AdminReader } from './admin';
import { GetTenantPlanGrants, GrantPlan, RevokePlanGrant, parseExpiresAt } from './plan-grants';

const TENANT = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const ADMIN = 'user_admin';

const runner = {
  run: <T>(_tenantId: string, work: () => Promise<T>) => work(),
  runAsUser: <T>(_userId: string, work: () => Promise<T>) => work(),
  runAsSystem: <T>(work: () => Promise<T>) => work(),
};

/** Same semantics as the table: one open (not revoked) grant per tenant. */
class InMemoryPlanGrants implements PlanGrantRepository {
  rows: PlanGrant[] = [];

  async findOpen(tenantId: string) {
    return this.rows.find((row) => row.tenantId === tenantId && !row.revokedAt) ?? null;
  }

  async list(tenantId: string, limit: number) {
    return this.rows.filter((row) => row.tenantId === tenantId).sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()).slice(0, limit);
  }

  async insert(grant: PlanGrant) {
    if (await this.findOpen(grant.tenantId)) throw new ConflictError('open grant');
    this.rows.push({ ...grant });
  }

  async close(id: string, at: Date, by: string) {
    const row = this.rows.find((candidate) => candidate.id === id && !candidate.revokedAt);
    if (!row) return false;
    row.revokedAt = at;
    row.revokedBy = by;
    return true;
  }
}

function setup() {
  let now = new Date('2026-07-20T12:00:00Z');
  let ids = 0;
  const clock = { newId: () => `00000000-0000-4000-8000-${String(++ids).padStart(12, '0')}`, now: () => now };
  const { repository, catalog } = testCatalog();
  const grants = new InMemoryPlanGrants();
  const audit: AuditEntry[] = [];
  const logger = { record: async (entry: AuditEntry) => void audit.push(entry), recordDetached: async () => undefined };
  const reader = { tenantStatus: async (id: string) => (id === TENANT ? 'active' : null) } as unknown as AdminReader;
  return {
    grants,
    audit,
    repository,
    catalog,
    setNow: (value: string) => {
      now = new Date(value);
    },
    get: new GetTenantPlanGrants(runner, reader, grants, catalog, () => now),
    grant: new GrantPlan(runner, reader, grants, catalog, logger, clock),
    revoke: new RevokePlanGrant(runner, reader, grants, catalog, logger, () => now),
  };
}

describe('granting a plan (platform admin)', () => {
  it('grants an active paid plan with an expiry, audited in the tenant\'s trail', async () => {
    const s = setup();
    const view = await s.grant.execute(TENANT, ADMIN, { planKey: 'scale', reason: '  Parceria Casa del Raro ', expiresAt: '2026-12-31T23:59:59-03:00' });

    assert.deepEqual(
      [view.planKey, view.planName, view.reason, view.grantedBy, view.status, view.expiresAt?.toISOString(), view.startsAt.toISOString()],
      ['scale', 'Scale', 'Parceria Casa del Raro', ADMIN, 'active', '2027-01-01T02:59:59.000Z', '2026-07-20T12:00:00.000Z'],
    );
    assert.equal(s.audit.length, 1);
    assert.equal(s.audit[0]!.action, 'admin.billing.plan_granted');
    assert.equal(s.audit[0]!.tenantId, TENANT);
    assert.deepEqual(s.audit[0]!.changes, {
      planKey: { before: null, after: 'scale' },
      reason: { after: 'Parceria Casa del Raro' },
      expiresAt: { before: null, after: '2027-01-01T02:59:59.000Z' },
    });
    const current = await s.get.execute(TENANT);
    assert.equal(current.active?.id, view.id);
    assert.equal(current.history.length, 1);
  });

  it('replaces the open grant, closing it, and keeps both in the history', async () => {
    const s = setup();
    const first = await s.grant.execute(TENANT, ADMIN, { planKey: 'pro', reason: 'Teste interno' });
    s.setNow('2026-07-21T12:00:00Z');
    const second = await s.grant.execute(TENANT, 'user_other', { planKey: 'scale', reason: 'Upgrade da parceria', expiresAt: null });

    const { active, history } = await s.get.execute(TENANT);
    assert.equal(active?.id, second.id);
    assert.deepEqual(history.map((grant) => [grant.id, grant.status]), [[second.id, 'active'], [first.id, 'revoked']]);
    assert.equal(history[1]!.revokedBy, 'user_other');
    assert.deepEqual(s.audit[1]!.changes!.planKey, { before: 'pro', after: 'scale' });
  });

  it('refuses unknown, default and archived plans, a short reason and a bad expiry', async () => {
    const s = setup();
    s.repository.plans.find((plan) => plan.key === 'scale')!.status = 'archived';
    s.catalog.invalidate();
    await assert.rejects(s.grant.execute(TENANT, ADMIN, { planKey: 'nope', reason: 'Parceria' }), /unknown plan/);
    await assert.rejects(s.grant.execute(TENANT, ADMIN, { planKey: 'free', reason: 'Parceria' }), /default plan cannot be granted/);
    await assert.rejects(s.grant.execute(TENANT, ADMIN, { planKey: 'scale', reason: 'Parceria' }), /archived plans cannot be granted/);
    await assert.rejects(s.grant.execute(TENANT, ADMIN, { planKey: 'pro', reason: 'ok' }), ValidationError);
    await assert.rejects(s.grant.execute(TENANT, ADMIN, { planKey: 'pro', reason: 'Parceria', expiresAt: '2026-07-01T00:00:00Z' }), /in the future/);
    await assert.rejects(s.grant.execute(TENANT, ADMIN, { planKey: 'pro', reason: 'Parceria', expiresAt: '31/12/2026' }), /ISO date-time/);
    await assert.rejects(s.grant.execute(OTHER, ADMIN, { planKey: 'pro', reason: 'Parceria' }), NotFoundError);
    await assert.rejects(s.grant.execute('not-a-uuid', ADMIN, { planKey: 'pro', reason: 'Parceria' }), ValidationError);
    assert.equal(s.grants.rows.length, 0);
    assert.equal(s.audit.length, 0);
  });

  it('closes an expired grant that was still open when a new one is given, keeping it as expired', async () => {
    const s = setup();
    const old = await s.grant.execute(TENANT, ADMIN, { planKey: 'pro', reason: 'Teste curto', expiresAt: '2026-07-25T00:00:00Z' });
    s.setNow('2026-08-01T12:00:00Z');
    assert.equal((await s.get.execute(TENANT)).active, null);

    await s.grant.execute(TENANT, ADMIN, { planKey: 'scale', reason: 'Nova parceria' });
    const { history } = await s.get.execute(TENANT);
    assert.equal(history.find((grant) => grant.id === old.id)?.status, 'expired');
    assert.deepEqual(s.audit[1]!.changes!.planKey, { before: null, after: 'scale' }, 'the expired one no longer counted');
  });
});

describe('revoking a plan grant', () => {
  it('ends the active grant now and audits it', async () => {
    const s = setup();
    const granted = await s.grant.execute(TENANT, ADMIN, { planKey: 'pro', reason: 'Parceria' });
    s.setNow('2026-07-22T12:00:00Z');
    const revoked = await s.revoke.execute(TENANT, 'user_other');

    assert.deepEqual([revoked.id, revoked.status, revoked.revokedBy, revoked.revokedAt?.toISOString()], [granted.id, 'revoked', 'user_other', '2026-07-22T12:00:00.000Z']);
    assert.equal(s.audit[1]!.action, 'admin.billing.plan_grant_revoked');
    assert.equal((await s.get.execute(TENANT)).active, null);
    await assert.rejects(s.revoke.execute(TENANT, ADMIN), ConflictError);
  });

  it('refuses when the grant already expired or the tenant is unknown', async () => {
    const s = setup();
    await assert.rejects(s.revoke.execute(TENANT, ADMIN), /no active plan grant/);
    await s.grant.execute(TENANT, ADMIN, { planKey: 'pro', reason: 'Parceria', expiresAt: '2026-07-25T00:00:00Z' });
    s.setNow('2026-07-26T00:00:00Z');
    await assert.rejects(s.revoke.execute(TENANT, ADMIN), ConflictError);
    await assert.rejects(s.revoke.execute(OTHER, ADMIN), NotFoundError);
  });
});

describe('parseExpiresAt', () => {
  const now = new Date('2026-07-20T12:00:00Z');
  it('accepts no expiry and ISO date-times with a zone within 5 years', () => {
    assert.equal(parseExpiresAt(undefined, now), null);
    assert.equal(parseExpiresAt(null, now), null);
    assert.equal(parseExpiresAt('', now), null);
    assert.equal(parseExpiresAt('2026-07-21T00:00:00.000Z', now)?.toISOString(), '2026-07-21T00:00:00.000Z');
    assert.throws(() => parseExpiresAt('2026-07-21T00:00:00', now), ValidationError, 'no zone');
    assert.throws(() => parseExpiresAt('2026-02-30T00:00:00Z', now), ValidationError);
    assert.throws(() => parseExpiresAt('2032-01-01T00:00:00Z', now), /within 5 years/);
  });
});
