import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { Client } from 'pg';
import { CreateStore, UpdateStore } from '../../tenancy/application/use-cases';
import { DrizzleStoreRepository } from '../../tenancy/infrastructure/drizzle-repositories';
import { ChangeMemberRole } from '../../identity/application/team-use-cases';
import { DrizzleMembershipRepository } from '../../identity/infrastructure/drizzle-identity.repositories';
import { requestContext } from '../../../shared/infrastructure/observability/request-context';
import * as schema from '../../../shared/infrastructure/persistence/schema';
import { causedBy, createSeedKit } from '../../../shared/infrastructure/persistence/testing/seed';
import { ExportAuditLogs, ListAuditLogs } from '../application/audit';
import { AUDIT_ACTIONS } from '../domain/audit';
import { purgeAuditLogs } from './audit-purge';
import { DrizzleAuditLogReader, DrizzleAuditLogger } from './drizzle-audit';

const url = process.env.TEST_DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;

describe('audit log against a migrated database', { skip: url ? false : 'TEST_DATABASE_URL is not set' }, () => {
  let kit: ReturnType<typeof createSeedKit>;
  let audit: DrizzleAuditLogger;
  let reader: DrizzleAuditLogReader;
  before(() => {
    kit = createSeedKit(url!);
    audit = new DrizzleAuditLogger(kit.db, kit.db);
    reader = new DrizzleAuditLogReader(kit.db);
  });
  after(() => kit.close());

  const entry = (tenantId: string, over: Partial<Parameters<DrizzleAuditLogger['record']>[0]> = {}) => ({
    tenantId,
    action: AUDIT_ACTIONS.productUpdated,
    entityType: 'product',
    entityId: randomUUID(),
    summary: 'Product updated',
    ...over,
  });
  const logsOf = (tenantId: string) => kit.db.run(tenantId, () => reader.list({}, { limit: 100, offset: 0 }));

  it('is written in the same transaction as the audited change: both commit, or neither does', async () => {
    const { tenant } = await kit.tenant();
    const stores = new DrizzleStoreRepository(kit.db);
    const createStore = new CreateStore(kit.db, stores, undefined, undefined, null, audit);
    const created = await createStore.execute(tenant.id, { name: 'Loja Auditada', slug: `aud-${randomUUID().slice(0, 8)}` });
    const afterCreate = await logsOf(tenant.id);
    assert.ok(afterCreate.some((row) => row.action === 'store.created' && row.entityId === created.id));

    // The audited action fails after the entry was written: nothing of it may remain
    await assert.rejects(
      kit.db.run(tenant.id, async () => {
        await audit.record(entry(tenant.id, { action: AUDIT_ACTIONS.storeUpdated, entityType: 'store', summary: 'will roll back' }));
        throw new Error('the action failed');
      }),
      /the action failed/,
    );
    assert.ok(!(await logsOf(tenant.id)).some((row) => row.summary === 'will roll back'));

    // A store update that violates a rule (duplicate slug) writes no entry either
    const other = await createStore.execute(tenant.id, { name: 'Outra', slug: `aud-${randomUUID().slice(0, 8)}` });
    const before = (await logsOf(tenant.id)).length;
    await assert.rejects(new UpdateStore(kit.db, stores, undefined, audit).execute(tenant.id, other.id, { slug: created.slug }));
    assert.equal((await logsOf(tenant.id)).length, before);
  });

  it('records who, from where, with sanitized changes (no contact data, no secrets)', async () => {
    const { tenant, store } = await kit.tenant();
    const update = new UpdateStore(kit.db, new DrizzleStoreRepository(kit.db), undefined, audit);
    await requestContext.run(
      { requestId: 'req-audit-0001', ip: '203.0.113.7', userAgent: 'Mozilla/5.0 (test)', actor: { type: 'user', id: 'user-42', label: 'Maria Dona' } },
      () => update.execute(tenant.id, store.id, { name: 'Loja Renomeada', contactEmail: 'dono@example.com', notifyBuyersOnRefund: false, status: 'suspended' }),
    );
    const rows = await logsOf(tenant.id);
    const updated = rows.find((row) => row.action === 'store.updated')!;
    assert.deepEqual([updated.actorType, updated.actorId, updated.actorLabel, updated.requestId, updated.ip, updated.userAgent], ['user', 'user-42', 'Maria Dona', 'req-audit-0001', '203.0.113.7', 'Mozilla/5.0 (test)']);
    assert.deepEqual(updated.changes?.name, { before: 'Loja', after: 'Loja Renomeada' });
    assert.deepEqual(updated.changes?.notifyBuyersOnRefund, { before: true, after: false });
    assert.deepEqual(updated.changes?.status, { before: 'active', after: 'suspended' });
    assert.equal(updated.changes?.slug, undefined, 'unchanged fields are not recorded');
    assert.deepEqual(updated.changes?.redactedFields, ['contactEmail'], 'personal data shows up by name only');
    assert.ok(!JSON.stringify(updated.changes).includes('dono@example.com'), 'the e-mail address stays out of the trail');
    assert.ok(rows.some((row) => row.action === 'store.status_changed' && row.changes?.status && (row.changes.status as { after: string }).after === 'suspended' && Object.keys(row.changes).length === 1));
    assert.equal(updated.storeId, store.id);
  });

  it('keeps secret-like field names out of the stored row, however they are nested', async () => {
    const { tenant } = await kit.tenant();
    await kit.db.run(tenant.id, () =>
      audit.record(entry(tenant.id, { entityType: 'store', changes: { name: { before: 'A', after: 'B' }, secretKey: { after: 'sk_live_0123456789abcdef' }, apiToken: { before: 'x', after: 'y' } } })),
    );
    const [row] = await logsOf(tenant.id);
    assert.deepEqual(row!.changes, { name: { before: 'A', after: 'B' } });
    const raw = await kit.db.run(tenant.id, () => kit.db.tx.select({ changes: schema.auditLogs.changes }).from(schema.auditLogs));
    assert.ok(!/secret|token|sk_live/i.test(JSON.stringify(raw)));
  });

  it('is append-only for the runtime role: no UPDATE, DELETE or TRUNCATE', async () => {
    const { tenant } = await kit.tenant();
    await kit.db.run(tenant.id, () => audit.record(entry(tenant.id)));
    await assert.rejects(kit.db.run(tenant.id, () => kit.db.tx.update(schema.auditLogs).set({ summary: 'rewritten' })), causedBy(/permission denied/));
    await assert.rejects(kit.db.run(tenant.id, () => kit.db.tx.delete(schema.auditLogs)), causedBy(/permission denied/));
    await assert.rejects(kit.pool.query('truncate audit_logs'), /permission denied/);
    assert.equal((await logsOf(tenant.id)).length, 1);
  });

  it('isolates tenants (RLS): others see nothing and cannot write for you; platform-level entries need the system scope', async () => {
    const a = await kit.tenant();
    const b = await kit.tenant();
    await kit.db.run(a.tenant.id, () => audit.record(entry(a.tenant.id)));
    assert.equal((await logsOf(b.tenant.id)).length, 0);
    assert.equal((await kit.pool.query('select count(*)::int as n from audit_logs')).rows[0].n, 0, 'without a scope nothing is visible');
    await assert.rejects(kit.db.run(b.tenant.id, () => audit.record(entry(a.tenant.id))), causedBy(/row-level security/));
    const platform = { ...entry(b.tenant.id), tenantId: null, action: AUDIT_ACTIONS.adminTenantViewed, entityType: 'tenant', actor: { type: 'platform_admin' as const, id: 'user_admin', label: 'Admin' } };
    await assert.rejects(kit.db.run(b.tenant.id, () => audit.record(platform)), causedBy(/row-level security/));
    await kit.db.runAsSystem(() => audit.record(platform));
    // the tenant column is required for people: a null tenant is refused for a user actor even in the system scope
    await assert.rejects(kit.db.runAsSystem(() => audit.record({ ...platform, actor: { type: 'user', id: 'u', label: null } })), causedBy(/audit_logs_tenant_required/));
    const everything = await kit.db.runAsSystem(() => reader.list({ tenantId: a.tenant.id }, { limit: 10, offset: 0 }));
    assert.equal(everything.length, 1);
  });

  it('lists with filters, newest first, paginated with a truthful total', async () => {
    const { tenant, store } = await kit.tenant();
    const list = new ListAuditLogs(kit.db, reader);
    for (let index = 0; index < 5; index += 1) await kit.db.run(tenant.id, () => audit.record(entry(tenant.id, { action: AUDIT_ACTIONS.orderCancelled, entityType: 'order', entityId: `o${index}`, storeId: store.id })));
    await kit.db.run(tenant.id, () => audit.record(entry(tenant.id, { action: AUDIT_ACTIONS.orderRefundRequested, entityType: 'refund', entityId: 'r1', storeId: store.id })));
    await kit.db.run(tenant.id, () => audit.record(entry(tenant.id, { action: AUDIT_ACTIONS.productCreated, entityType: 'product', entityId: 'p1' })));

    const orderPrefix = await list.execute(tenant.id, { action: 'order.', limit: '2', offset: '0' });
    assert.equal(orderPrefix.total, 6);
    assert.equal(orderPrefix.items.length, 2);
    assert.ok(orderPrefix.items.every((row) => row.action.startsWith('order.')));
    const page2 = await list.execute(tenant.id, { action: 'order.', limit: '2', offset: '4' });
    assert.equal(page2.items.length, 2);
    assert.equal((await list.execute(tenant.id, { action: 'order.refund.requested' })).total, 1);
    assert.equal((await list.execute(tenant.id, { entityType: 'order', entityId: 'o3' })).total, 1);
    assert.equal((await list.execute(tenant.id, { storeId: store.id })).total, 6);
    assert.equal((await list.execute(tenant.id, { from: new Date(Date.now() + 3_600_000).toISOString() })).total, 0);
    assert.equal((await list.execute(tenant.id, { action: 'o_der.' })).total, 0, 'an underscore in the prefix is literal, not a LIKE wildcard');
    await assert.rejects(list.execute(tenant.id, { action: 'order%' }), /action is not valid/);
    const sorted = [...orderPrefix.items].sort((x, y) => y.occurredAt.getTime() - x.occurredAt.getTime());
    assert.deepEqual(orderPrefix.items.map((row) => row.id), sorted.map((row) => row.id));
  });

  it('exports with a row cap and audits the export itself', async () => {
    const { tenant } = await kit.tenant();
    for (let index = 0; index < 4; index += 1) await kit.db.run(tenant.id, () => audit.record(entry(tenant.id, { summary: index === 0 ? '=cmd|calc' : 'fine' })));
    const exporter = new ExportAuditLogs(kit.db, reader, audit, 3);
    const first = await exporter.execute(tenant.id, {});
    assert.deepEqual([first.rows.length, first.truncated], [3, true]);
    const logs = await logsOf(tenant.id);
    const exported = logs.find((row) => row.action === 'audit.exported')!;
    assert.deepEqual(exported.changes?.rows, { after: 3 });
    assert.deepEqual(exported.changes?.truncated, { after: true });
    const second = await new ExportAuditLogs(kit.db, reader, audit, 100).execute(tenant.id, { action: 'product.' });
    assert.equal(second.truncated, false);
    assert.equal(second.rows.length, 4);
  });

  it('records a member role change inside the use case (real adapters)', async () => {
    const { tenant, user } = await kit.tenant();
    const memberships = new DrizzleMembershipRepository(kit.db);
    const [membership] = await kit.db.run(tenant.id, () => memberships.list());
    assert.ok(membership);
    await assert.rejects(new ChangeMemberRole(kit.db, memberships, audit).execute({ userId: user.id, tenantId: tenant.id, role: 'owner' }, membership.id, 'admin'), /at least one owner/);
    assert.ok(!(await logsOf(tenant.id)).some((row) => row.action === 'member.role_changed'), 'a refused change leaves no entry');
  });

  describe('retention (owner role)', { skip: ownerUrl ? false : 'DATABASE_MIGRATION_URL is not set' }, () => {
    it('the trigger refuses UPDATE/DELETE even for the owner; only the purge, which flags itself, may delete old entries', async () => {
      const { tenant } = await kit.tenant();
      const old = new Date(Date.now() - 400 * 86_400_000);
      await kit.db.run(tenant.id, () => kit.db.tx.insert(schema.auditLogs).values({ tenantId: tenant.id, occurredAt: old, actorType: 'system', action: 'order.created', entityType: 'order', summary: 'old' }));
      await kit.db.run(tenant.id, () => audit.record(entry(tenant.id, { summary: 'recent' })));

      const owner = new Client({ connectionString: ownerUrl });
      await owner.connect();
      try {
        await assert.rejects(owner.query('update audit_logs set summary = $1 where tenant_id = $2', ['x', tenant.id]), /append-only/);
        await assert.rejects(owner.query('delete from audit_logs where tenant_id = $1', [tenant.id]), /append-only/);
        await assert.rejects(owner.query('truncate audit_logs'), /append-only/);

        const dry = await purgeAuditLogs(owner, { olderThanDays: 365, apply: false });
        assert.equal(dry.applied, false);
        assert.ok(dry.matching >= 1);
        assert.equal((await logsOf(tenant.id)).length, 2, 'a dry run deletes nothing');

        const applied = await purgeAuditLogs(owner, { olderThanDays: 365, apply: true, batchSize: 1 });
        assert.ok(applied.deleted >= 1);
        assert.deepEqual((await logsOf(tenant.id)).map((row) => row.summary), ['recent']);
      } finally {
        await owner.end();
      }
    });
  });
});
