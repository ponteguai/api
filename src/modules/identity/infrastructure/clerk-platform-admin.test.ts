import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { UnavailableError } from '../../../shared/domain/errors';
import { ClerkPlatformAdminChecker } from './clerk-adapters';
import { FakeClerk } from './testing/fake-clerk';

const SECRET = 'sk_test_FAKE_CLERK_SECRET_KEY_0002';

describe('ClerkPlatformAdminChecker', () => {
  const clerk = new FakeClerk();
  let apiUrl = '';

  before(async () => {
    clerk.validSecret = SECRET;
    apiUrl = await clerk.start();
  });
  after(() => clerk.stop());

  function build(options: { now?: () => number; ttlMs?: number; timeoutMs?: number; maxEntries?: number; warnings?: string[] } = {}) {
    return new ClerkPlatformAdminChecker({
      secretKey: SECRET,
      apiUrl,
      ...(options.now ? { now: options.now } : {}),
      ...(options.ttlMs !== undefined ? { ttlMs: options.ttlMs } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.maxEntries !== undefined ? { maxEntries: options.maxEntries } : {}),
      ...(options.warnings ? { warn: (message: string) => options.warnings!.push(message) } : {}),
    });
  }
  const lookups = (id: string) => clerk.requests.filter((request) => request.path === `/v1/users/${id}`).length;
  let n = 0;
  const user = (fields: Parameters<FakeClerk['addUser']>[1] = {}) => clerk.addUser(`user_t${(n += 1)}_${Math.random().toString(36).slice(2, 8)}`, fields).id;

  it('asks the Clerk Backend API for the user with the secret key and grants only publicMetadata.role = "admin"', async () => {
    const checker = build();
    const admin = user({ publicMetadata: { role: 'admin' } });
    assert.equal(await checker.isPlatformAdmin(admin), true);
    const request = clerk.requests.find((candidate) => candidate.path === `/v1/users/${admin}`)!;
    assert.deepEqual([request.method, request.authorization], ['GET', `Bearer ${SECRET}`]);

    assert.equal(await checker.isPlatformAdmin(user()), false);
    assert.equal(await checker.isPlatformAdmin(user({ unsafeMetadata: { role: 'admin' } })), false, 'unsafeMetadata is never trusted');
    assert.equal(await checker.isPlatformAdmin(user({ publicMetadata: { role: 'Admin' } })), false);
    assert.equal(await checker.isPlatformAdmin(user({ publicMetadata: { role: ['admin'] } })), false);
    assert.equal(await checker.isPlatformAdmin(user({ publicMetadata: { role: { name: 'admin' } } })), false);
    assert.equal(await checker.isPlatformAdmin(user({ publicMetadata: { role: 'owner' } })), false);
  });

  it('denies a user Clerk does not know (a deleted account) without failing', async () => {
    assert.equal(await build().isPlatformAdmin('user_unknown_to_clerk'), false);
  });

  it('never calls Clerk for something that is not a Clerk user id', async () => {
    const before = clerk.requests.length;
    for (const id of ['', '../users', 'a b', 'user_1?x=y', 'x'.repeat(101)]) assert.equal(await build().isPlatformAdmin(id), false);
    assert.equal(clerk.requests.length, before);
  });

  it('caches answers per user for the TTL, positive and negative, and asks again after it', async () => {
    let at = 1_000;
    const checker = build({ now: () => at });
    const admin = user({ publicMetadata: { role: 'admin' } });
    const stranger = user();
    for (let i = 0; i < 3; i += 1) {
      assert.equal(await checker.isPlatformAdmin(admin), true);
      assert.equal(await checker.isPlatformAdmin(stranger), false);
    }
    assert.deepEqual([lookups(admin), lookups(stranger)], [1, 1]);

    clerk.users.get(admin)!.publicMetadata = {};
    clerk.users.get(stranger)!.publicMetadata = { role: 'admin' };
    at += 29_999;
    assert.equal(await checker.isPlatformAdmin(admin), true, 'still inside the 30 s window');
    assert.equal(await checker.isPlatformAdmin(stranger), false);
    at += 2;
    assert.equal(await checker.isPlatformAdmin(admin), false, 'revoked: effective once the cache lapses');
    assert.equal(await checker.isPlatformAdmin(stranger), true, 'granted: effective once the cache lapses');
    assert.deepEqual([lookups(admin), lookups(stranger)], [2, 2]);
  });

  it('shares one Clerk call between concurrent requests of the same user', async () => {
    let calls = 0;
    const checker = new ClerkPlatformAdminChecker({
      secretKey: SECRET,
      getUser: async () => {
        calls += 1;
        await new Promise((resolve) => setTimeout(resolve, 30));
        return { publicMetadata: { role: 'admin' } };
      },
    });
    const answers = await Promise.all([checker.isPlatformAdmin('user_same'), checker.isPlatformAdmin('user_same'), checker.isPlatformAdmin('user_same')]);
    assert.deepEqual(answers, [true, true, true]);
    assert.equal(calls, 1);
  });

  it('keeps at most maxEntries users, dropping the oldest first', async () => {
    const checker = build({ maxEntries: 2 });
    const [a, b, c] = [user(), user(), user()] as [string, string, string];
    for (const id of [a, b, c]) await checker.isPlatformAdmin(id);
    await checker.isPlatformAdmin(c);
    await checker.isPlatformAdmin(b);
    assert.deepEqual([lookups(a), lookups(b), lookups(c)], [1, 1, 1]);
    await checker.isPlatformAdmin(a);
    assert.equal(lookups(a), 2, 'the oldest answer was dropped');
  });

  it('fails closed on a Clerk 500, 429, an invalid secret key or a timeout: UnavailableError, never a grant, nothing cached', async () => {
    const warnings: string[] = [];
    let at = 5_000;
    const checker = build({ now: () => at, timeoutMs: 100, warnings });
    const admin = user({ publicMetadata: { role: 'admin' } });
    const fail = (status: number, body?: unknown, delayMs?: number) => clerk.script.set(`GET /v1/users/${admin}`, [{ status, body, ...(delayMs ? { delayMs } : {}) }]);

    fail(500, { errors: [{ code: 'internal_error', message: 'boom' }] });
    await assert.rejects(checker.isPlatformAdmin(admin), UnavailableError);
    fail(429, { errors: [{ code: 'rate_limit_exceeded', message: 'slow down' }] });
    await assert.rejects(checker.isPlatformAdmin(admin), UnavailableError);
    fail(401, { errors: [{ code: 'authorization_invalid', message: 'Invalid secret key' }] });
    await assert.rejects(checker.isPlatformAdmin(admin), UnavailableError);
    fail(200, {}, 400);
    await assert.rejects(checker.isPlatformAdmin(admin), UnavailableError, 'slower than the lookup timeout');

    assert.equal(await checker.isPlatformAdmin(admin), true, 'recovers at once: failures are not remembered');
    assert.equal(warnings.length, 1, 'the warning is throttled to one per minute');
    assert.match(warnings[0]!, /Platform admin check denied.*HTTP 500/);
    assert.ok(!warnings[0]!.includes(SECRET));

    clerk.users.get(admin)!.publicMetadata = {};
    at += 61_000;
    fail(500);
    await assert.rejects(checker.isPlatformAdmin(admin), UnavailableError);
    assert.equal(warnings.length, 2, 'a minute later it warns again');
  });
});
