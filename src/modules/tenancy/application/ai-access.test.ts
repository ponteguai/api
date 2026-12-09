import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { TenantTransactionRunner } from '../../../shared/application/tenant-transaction-runner.port';
import { NotFoundError, ValidationError } from '../../../shared/domain/errors';
import type { AuditEntry } from '../../audit/domain/audit';
import type { AuditLogger } from '../../audit/application/audit';
import { GetAiAccess, SetAiAccess } from './ai-access';
import type { TenantRepository } from './ports';

const TENANT = '3f2c1d0e-8a7b-4c6d-9e5f-0a1b2c3d4e5f';
const runner: TenantTransactionRunner = { run: (_tenant, work) => work(), runAsUser: (_user, work) => work(), runAsSystem: (work) => work() };

function fakes(initial: { enabled: boolean; updatedAt: Date | null } | null = { enabled: false, updatedAt: null }) {
  const state = { access: initial };
  const entries: AuditEntry[] = [];
  const tenants = {
    findAiAccess: async () => state.access,
    setAiAccess: async (_id: string, enabled: boolean, now: Date) => {
      state.access = { enabled, updatedAt: now };
    },
  } as unknown as TenantRepository;
  const audit: AuditLogger = { record: async (entry) => void entries.push(entry), recordDetached: async () => undefined };
  return { state, entries, tenants, audit };
}

describe('AI access of a company', () => {
  it('is off until the owner turns it on, and reads back what was saved', async () => {
    const { tenants, audit } = fakes();
    const now = new Date('2026-05-01T12:00:00Z');
    assert.deepEqual(await new GetAiAccess(runner, tenants).execute(TENANT), { enabled: false, updatedAt: null });
    assert.deepEqual(await new SetAiAccess(runner, tenants, () => now, audit).execute(TENANT, { enabled: true }), { enabled: true, updatedAt: now });
    assert.deepEqual(await new GetAiAccess(runner, tenants).execute(TENANT), { enabled: true, updatedAt: now });
  });

  it('writes one audit entry with before and after, and no personal data', async () => {
    const { tenants, audit, entries } = fakes({ enabled: true, updatedAt: null });
    await new SetAiAccess(runner, tenants, undefined, audit).execute(TENANT, { enabled: false });
    assert.equal(entries.length, 1);
    assert.equal(entries[0]!.action, 'tenant.ai_access_changed');
    assert.equal(entries[0]!.tenantId, TENANT);
    assert.deepEqual(entries[0]!.changes, { aiAccessEnabled: { before: true, after: false } });
  });

  it('refuses anything but a boolean, a bad tenant id and a tenant that does not exist', async () => {
    const { tenants, audit } = fakes();
    const set = new SetAiAccess(runner, tenants, undefined, audit);
    for (const enabled of ['true', 1, null, undefined]) await assert.rejects(set.execute(TENANT, { enabled }), ValidationError);
    await assert.rejects(set.execute('nope', { enabled: true }), ValidationError);
    await assert.rejects(new SetAiAccess(runner, fakes(null).tenants).execute(TENANT, { enabled: true }), NotFoundError);
    await assert.rejects(new GetAiAccess(runner, fakes(null).tenants).execute(TENANT), NotFoundError);
  });
});
