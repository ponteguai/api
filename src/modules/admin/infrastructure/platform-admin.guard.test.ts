import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import 'reflect-metadata';
import { NotFoundException, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ForbiddenError, TenantSuspendedError, UnauthenticatedError, UnavailableError, ValidationError } from '../../../shared/domain/errors';
import { requestContext } from '../../../shared/infrastructure/observability/request-context';
import type { AuthenticateToken, ResolveTenantAccess } from '../../identity/application/account-use-cases';
import { publicSuspensionReason } from '../../identity/application/account-use-cases';
import type { PlatformAdminChecker } from '../../identity/application/ports';
import type { User } from '../../identity/domain/identity';
import { AllowSuspendedTenant, Permission } from '../../identity/infrastructure/auth-context';
import { TenantAccessGuard } from '../../identity/infrastructure/auth.guards';
import { PlatformAdminGuard } from './platform-admin.guard';

const user = (clerkUserId: string): User => ({ id: '11111111-1111-4111-8111-111111111111', clerkUserId, email: 'admin@example.com', emailVerified: true, name: 'Admin Silva', createdAt: new Date(), deletedAt: null });
const authenticateAs = (clerkUserId: string) => ({ execute: (token: string) => (token === 'good' ? Promise.resolve(user(clerkUserId)) : Promise.reject(new UnauthenticatedError())) }) as unknown as AuthenticateToken;

function http(headers: Record<string, string>, handler: object = {}, controller: object = class {}) {
  const request: Record<string, unknown> = { headers: Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value])), header: (name: string) => headers[name.toLowerCase()] ?? headers[name] };
  const context = { switchToHttp: () => ({ getRequest: () => request }), getHandler: () => handler, getClass: () => controller } as unknown as ExecutionContext;
  return { request, context };
}

describe('PlatformAdminGuard', () => {
  const checker = (admins: string[]): PlatformAdminChecker => ({ isPlatformAdmin: (clerkUserId) => Promise.resolve(admins.includes(clerkUserId)) });

  it('answers 401 without a valid session, like every other route, whatever the role', async () => {
    const guard = new PlatformAdminGuard(checker(['user_admin_0001']), authenticateAs('user_admin_0001'));
    await assert.rejects(guard.canActivate(http({}).context), UnauthenticatedError);
    await assert.rejects(guard.canActivate(http({ authorization: 'Bearer bad' }).context), UnauthenticatedError);
  });

  it('hides the admin API from signed-in users who are not admins (404), before looking at anything else', async () => {
    const stranger = new PlatformAdminGuard(checker(['user_admin_0001']), authenticateAs('user_someone_else'));
    await assert.rejects(stranger.canActivate(http({ authorization: 'Bearer good' }).context), NotFoundException);
    await assert.rejects(stranger.canActivate(http({ authorization: 'Bearer good', 'x-tenant-id': '22222222-2222-4222-8222-222222222222' }).context), NotFoundException, 'a tenant header tells a non-admin nothing');
  });

  it('refuses an admin who sends x-tenant-id (400): admins never act inside a tenant', async () => {
    const guard = new PlatformAdminGuard(checker(['user_admin_0001']), authenticateAs('user_admin_0001'));
    await assert.rejects(guard.canActivate(http({ authorization: 'Bearer good', 'x-tenant-id': '22222222-2222-4222-8222-222222222222' }).context), ValidationError);
  });

  it('lets an admin in and makes them the audit actor (platform_admin), without a tenant', async () => {
    const guard = new PlatformAdminGuard(checker(['user_other_9999', 'user_admin_0001']), authenticateAs('user_admin_0001'));
    const { request, context } = http({ authorization: 'Bearer good' });
    await requestContext.run({ requestId: 'req-guard-0001' }, async () => {
      assert.equal(await guard.canActivate(context), true);
      assert.deepEqual(requestContext.getStore()?.actor, { type: 'platform_admin', id: 'user_admin_0001', label: 'Admin Silva' });
    });
    assert.equal((request.currentUser as User).clerkUserId, 'user_admin_0001');
    assert.equal(request.actor, undefined, 'no tenant actor: admins never act inside a tenant');
  });

  it('never lets anyone in when the role cannot be checked (the checker fails closed with a 503)', async () => {
    const down: PlatformAdminChecker = { isPlatformAdmin: () => Promise.reject(new UnavailableError('Clerk is down')) };
    const guard = new PlatformAdminGuard(down, authenticateAs('user_admin_0001'));
    await assert.rejects(guard.canActivate(http({ authorization: 'Bearer good' }).context), UnavailableError);
  });

  it('asks the checker with the verified Clerk user id only: the role is not read from the request', async () => {
    const asked: string[] = [];
    const spy: PlatformAdminChecker = { isPlatformAdmin: (id) => { asked.push(id); return Promise.resolve(false); } };
    const guard = new PlatformAdminGuard(spy, authenticateAs('user_real_0001'));
    await assert.rejects(guard.canActivate(http({ authorization: 'Bearer good', 'x-clerk-role': 'admin', 'x-platform-admin': 'true' }).context), NotFoundException);
    assert.deepEqual(asked, ['user_real_0001']);
  });
});

describe('TenantAccessGuard and suspended tenants', () => {
  const suspension = { reason: 'Chargebacks acima do limite', suspendedAt: new Date('2026-03-01T12:00:00Z') };
  const guardFor = (tenantStatus: 'active' | 'suspended', role: 'owner' | 'operator' = 'owner') =>
    new TenantAccessGuard(
      authenticateAs('user_member_0001'),
      { execute: () => Promise.resolve({ role, tenantStatus, suspension: tenantStatus === 'suspended' ? suspension : null }) } as unknown as ResolveTenantAccess,
      new Reflector(),
    );
  const tenantId = '22222222-2222-4222-8222-222222222222';

  class Routes {
    @Permission('billing:manage')
    normal() {}
    @Permission('billing:manage')
    @AllowSuspendedTenant()
    billingStatus() {}
  }
  const handler = (name: 'normal' | 'billingStatus') => Routes.prototype[name];

  it('answers 403 tenant_suspended on every tenant route but the billing status, carrying the reason and the date', async () => {
    const guard = guardFor('suspended');
    const headers = { authorization: 'Bearer good', 'x-tenant-id': tenantId };
    await assert.rejects(guard.canActivate(http(headers, handler('normal'), Routes).context), (error: unknown) => {
      assert.ok(error instanceof TenantSuspendedError);
      assert.deepEqual(error.details, { reason: 'Chargebacks acima do limite', suspendedAt: '2026-03-01T12:00:00.000Z' });
      return true;
    });
    assert.equal(await guard.canActivate(http(headers, handler('billingStatus'), Routes).context), true);
  });

  it('keeps ordinary behaviour for active tenants, and checks the role before revealing the suspension', async () => {
    const headers = { authorization: 'Bearer good', 'x-tenant-id': tenantId };
    assert.equal(await guardFor('active').canActivate(http(headers, handler('normal'), Routes).context), true);
    await assert.rejects(guardFor('suspended', 'operator').canActivate(http(headers, handler('normal'), Routes).context), ForbiddenError);
    assert.equal(new TenantSuspendedError().code, 'tenant_suspended');
  });

  it('makes the admin\'s reason safe for the tenant: one line, no secret-looking text, capped, null when empty', () => {
    assert.equal(publicSuspensionReason('Chargebacks\nacima do limite'), 'Chargebacks acima do limite');
    assert.ok(!publicSuspensionReason('vazou sk_live_0123456789abcdef na conversa')!.includes('sk_live_'));
    assert.equal(publicSuspensionReason('palavra '.repeat(100))!.length, 300);
    assert.equal(publicSuspensionReason('  \n '), null);
    assert.equal(publicSuspensionReason(null), null);
  });
});
