import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { can } from '../../../shared/domain/access';
import { ForbiddenError, ValidationError } from '../../../shared/domain/errors';
import {
  assertCanAssignRole,
  assertCanRemove,
  hashInvitationToken,
  isInvitationUsable,
  newInvitationToken,
  normalizeEmail,
  type Invitation,
} from './identity';

describe('permissions', () => {
  it('limits what each role can do', () => {
    assert.equal(can('owner', 'team:manage'), true);
    assert.equal(can('admin', 'payments:manage'), true);
    assert.equal(can('operator', 'orders:write'), true);
    assert.equal(can('operator', 'payments:manage'), false);
    assert.equal(can('operator', 'team:manage'), false);
    assert.equal(can('support', 'shipments:write'), true);
    assert.equal(can('support', 'orders:write'), false);
    assert.equal(can('support', 'read'), true);
  });

  it('keeps refunds and the audit log to owners and admins', () => {
    for (const permission of ['orders:refund', 'audit:read'] as const) {
      assert.deepEqual((['owner', 'admin', 'operator', 'support'] as const).map((role) => can(role, permission)), [true, true, false, false], permission);
    }
  });
});

describe('AI access permission', () => {
  it('belongs to owners only', () => {
    assert.deepEqual((['owner', 'admin', 'operator', 'support'] as const).map((role) => can(role, 'ai_access:manage')), [true, false, false, false]);
  });
});

describe('role assignment rules', () => {
  it('requires team:manage', () => {
    assert.throws(() => assertCanAssignRole('operator', 'support', 'operator'), ForbiddenError);
    assertCanAssignRole('admin', 'support', 'operator');
  });

  it('lets only owners touch the owner role', () => {
    assert.throws(() => assertCanAssignRole('admin', 'operator', 'owner'), ForbiddenError);
    assert.throws(() => assertCanAssignRole('admin', 'owner', 'admin'), ForbiddenError);
    assertCanAssignRole('owner', 'operator', 'owner');
    assertCanAssignRole('owner', 'owner', 'admin');
  });

  it('allows leaving but restricts removing others', () => {
    assertCanRemove('support', 'support', true);
    assert.throws(() => assertCanRemove('operator', 'support', false), ForbiddenError);
    assert.throws(() => assertCanRemove('admin', 'owner', false), ForbiddenError);
    assertCanRemove('admin', 'operator', false);
    assertCanRemove('owner', 'owner', false);
  });
});

describe('invitations', () => {
  it('generates unguessable tokens stored only as hashes', () => {
    const a = newInvitationToken();
    const b = newInvitationToken();
    assert.notEqual(a.token, b.token);
    assert.equal(a.tokenHash, hashInvitationToken(a.token));
    assert.ok(!a.tokenHash.includes(a.token));
    assert.ok(a.token.length >= 43);
  });

  it('is usable only while pending and unexpired', () => {
    const now = new Date('2026-01-10T00:00:00Z');
    const base: Invitation = {
      id: 'i', tenantId: 't', email: 'a@b.co', role: 'operator', tokenHash: 'h', invitedBy: 'u',
      expiresAt: new Date('2026-01-11T00:00:00Z'), acceptedAt: null, revokedAt: null, createdAt: now,
    };
    assert.equal(isInvitationUsable(base, now), true);
    assert.equal(isInvitationUsable({ ...base, expiresAt: now }, now), false);
    assert.equal(isInvitationUsable({ ...base, acceptedAt: now }, now), false);
    assert.equal(isInvitationUsable({ ...base, revokedAt: now }, now), false);
  });
});

describe('normalizeEmail', () => {
  it('lowercases and trims', () => {
    assert.equal(normalizeEmail('  Maria@Example.COM '), 'maria@example.com');
  });

  it('rejects invalid values', () => {
    for (const bad of ['', 'nope', 'a@b', 'a b@c.d', 5, `${'a'.repeat(250)}@x.co`]) {
      assert.throws(() => normalizeEmail(bad), ValidationError);
    }
  });
});
