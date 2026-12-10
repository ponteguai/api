import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import 'reflect-metadata';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { AppModule } from '../../../app.module';
import { AllExceptionsFilter } from '../../../shared/infrastructure/http/all-exceptions.filter';
import { API_PREFIX, UNVERSIONED_ROUTES } from '../../../shared/infrastructure/http/api-version';
import { applyRequestObservability } from '../../../shared/infrastructure/observability/http-setup';
import { createLogger } from '../../../shared/infrastructure/observability/logger';
import { MetricsService } from '../../../shared/infrastructure/observability/metrics';
import { createSeedKit } from '../../../shared/infrastructure/persistence/testing/seed';
import { DrizzleSubscriptionRepository } from '../../billing/infrastructure/drizzle-repositories';
import { BILLING_GATEWAY } from '../../billing/application/ports';
import { StripeBillingGateway } from '../../billing/infrastructure/stripe-gateway';
import { FakeStripeServer } from '../../billing/infrastructure/testing/fake-stripe-server';
import { limitsFixture } from '../../billing/infrastructure/testing/in-memory-plans';
import { UpsertClerkUser } from '../../identity/application/account-use-cases';
import { CLERK_USER_DIRECTORY, PLATFORM_ADMIN_CHECKER, TOKEN_VERIFIER } from '../../identity/application/ports';
import { DrizzleUserRepository } from '../../identity/infrastructure/drizzle-identity.repositories';
import { ClerkPlatformAdminChecker } from '../../identity/infrastructure/clerk-adapters';
import { FakeClerk } from '../../identity/infrastructure/testing/fake-clerk';

const url = process.env.TEST_DATABASE_URL;
const CLERK_SECRET = 'sk_test_FAKE_CLERK_SECRET_KEY_0001';

interface Reply {
  status: number;
  headers: Headers;
  body: any;
}

describe('platform admin (Clerk role) and subscription plans: the real application over HTTP, a fake Clerk and a fake Stripe', { skip: url ? false : 'TEST_DATABASE_URL is not set' }, () => {
  const kit = createSeedKit(url ?? 'postgres://unused');
  const clerk = new FakeClerk();
  const stripe = new FakeStripeServer();
  let app: NestExpressApplication;
  let base = '';
  const suffix = randomUUID().slice(0, 8);

  /** A person with a database user (the session token of these tests is the Clerk user id itself) and a Clerk record. */
  async function person(label: string, clerkFields: Parameters<FakeClerk['addUser']>[1] = {}) {
    const clerkUserId = `user_${label}_${suffix}`;
    clerk.addUser(clerkUserId, clerkFields);
    await new UpsertClerkUser(kit.db, new DrizzleUserRepository(kit.db)).execute({ clerkUserId, email: `${label}-${suffix}@example.com`, emailVerified: true, name: label });
    return clerkUserId;
  }

  async function call(token: string | null, method: string, path: string, options: { body?: unknown; headers?: Record<string, string> } = {}): Promise<Reply> {
    const response = await fetch(`${base}/${API_PREFIX}${path}`, {
      method,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(options.body ? { 'content-type': 'application/json' } : {}), ...options.headers },
      body: options.body ? JSON.stringify(options.body) : undefined,
    });
    return { status: response.status, headers: response.headers, body: await response.json().catch(() => null) };
  }

  before(async () => {
    clerk.validSecret = CLERK_SECRET;
    const clerkUrl = await clerk.start();
    const stripeUrl = new URL(await stripe.start());
    Object.assign(process.env, {
      NODE_ENV: 'test',
      DATABASE_URL: url,
      MASTER_KEY: randomBytes(32).toString('base64'),
      CLERK_SECRET_KEY: CLERK_SECRET,
      STRIPE_SECRET_KEY: 'sk_test_FAKE_STRIPE_KEY_0001',
      STRIPE_WEBHOOK_SECRET: 'whsec_fake_0001',
      APP_URL: 'https://app.example.com',
      PLATFORM_DOMAIN: 'lojas.example.com',
      AI_WORKER_CONCURRENCY: '0',
      CARRIER_SYNC_INTERVAL_MS: '0',
      LOG_LEVEL: 'silent',
    });
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      // Sessions are not what is under test: the token is the Clerk user id. The role lookup is the REAL adapter, over HTTP, against the fake Clerk.
      .overrideProvider(TOKEN_VERIFIER)
      .useValue({ verify: (token: string) => Promise.resolve({ clerkUserId: token }) })
      .overrideProvider(CLERK_USER_DIRECTORY)
      .useValue({ fetch: () => Promise.resolve(null) })
      .overrideProvider(PLATFORM_ADMIN_CHECKER)
      .useValue(new ClerkPlatformAdminChecker({ secretKey: CLERK_SECRET, apiUrl: clerkUrl }))
      // Likewise the REAL Stripe gateway, pointed at the fake Stripe server
      .overrideProvider(BILLING_GATEWAY)
      .useValue(new StripeBillingGateway({ secretKey: 'sk_test_FAKE_STRIPE_KEY_0001', host: stripeUrl.hostname, port: Number(stripeUrl.port), protocol: 'http' }))
      .compile();
    app = moduleRef.createNestApplication<NestExpressApplication>({ logger: false, rawBody: true });
    app.setGlobalPrefix(API_PREFIX, { exclude: UNVERSIONED_ROUTES });
    applyRequestObservability(app, { logger: createLogger({ level: 'silent', nodeEnv: 'test' }), metrics: app.get(MetricsService) });
    app.useBodyParser('json', { limit: '256kb' });
    app.useGlobalFilters(new AllExceptionsFilter());
    await app.listen(0, '127.0.0.1');
    base = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  });

  after(async () => {
    await app?.close();
    await clerk.stop();
    await stripe.stop();
    await kit.close();
  });

  describe('who is a platform admin', () => {
    it('answers 401 without a session, 404 to every signed-in user who is not an admin, 200 to a Clerk publicMetadata.role admin', async () => {
      assert.equal((await call(null, 'GET', '/admin/overview')).status, 401);

      const plain = await person('plain');
      assert.equal((await call(plain, 'GET', '/admin/overview')).status, 404);

      const admin = await person('admin', { publicMetadata: { role: 'admin' } });
      const ok = await call(admin, 'GET', '/admin/overview');
      assert.equal(ok.status, 200);
      assert.ok(ok.body.tenants);
      assert.equal((await call(admin, 'GET', '/admin/overview', { headers: { 'x-tenant-id': randomUUID() } })).status, 400, 'admins never act inside a tenant');
    });

    it('trusts nothing but publicMetadata.role === "admin": unsafeMetadata, other roles, case variants, non-strings, forged headers', async () => {
      const cases: [string, Parameters<FakeClerk['addUser']>[1]][] = [
        ['unsafe', { unsafeMetadata: { role: 'admin' } }],
        ['unsafeplusother', { publicMetadata: { role: 'owner' }, unsafeMetadata: { role: 'admin' } }],
        ['capital', { publicMetadata: { role: 'Admin' } }],
        ['upper', { publicMetadata: { role: 'ADMIN' } }],
        ['spaced', { publicMetadata: { role: ' admin' } }],
        ['array', { publicMetadata: { role: ['admin'] } }],
        ['object', { publicMetadata: { role: { name: 'admin' } } }],
        ['number', { publicMetadata: { role: 1 } }],
        ['boolean', { publicMetadata: { role: true } }],
        ['staff', { publicMetadata: { role: 'staff' } }],
        ['otherkey', { publicMetadata: { admin: true, isAdmin: 'admin' } }],
      ];
      for (const [label, fields] of cases) {
        const id = await person(label, fields);
        assert.equal((await call(id, 'GET', '/admin/overview')).status, 404, label);
      }
      const forger = await person('forger');
      const forged = { 'x-clerk-role': 'admin', 'x-platform-admin': 'true', 'x-user-role': 'admin', 'x-clerk-public-metadata': '{"role":"admin"}' };
      assert.equal((await call(forger, 'GET', '/admin/overview', { headers: forged })).status, 404);
    });

    it('asks Clerk once per user for 30 s (positive and negative answers), with the secret key as the bearer', async () => {
      const admin = await person('cached', { publicMetadata: { role: 'admin' } });
      const stranger = await person('cachedno');
      const before = clerk.requests.length;
      for (let i = 0; i < 3; i += 1) {
        assert.equal((await call(admin, 'GET', '/admin/overview')).status, 200);
        assert.equal((await call(stranger, 'GET', '/admin/overview')).status, 404);
      }
      const lookups = clerk.requests.slice(before).filter((request) => request.path === `/v1/users/${admin}` || request.path === `/v1/users/${stranger}`);
      assert.equal(lookups.length, 2);
      assert.ok(lookups.every((lookup) => lookup.method === 'GET' && lookup.authorization === `Bearer ${CLERK_SECRET}`));

      // Revoking takes effect once the cache lapses (unit-tested with a clock); a fresh user sees the change at once
      clerk.users.get(admin)!.publicMetadata = {};
      assert.equal((await call(admin, 'GET', '/admin/overview')).status, 200, 'still cached');
    });

    it('fails closed when Clerk cannot answer: 503, nobody gets in, and the failure is not remembered', async () => {
      const admin = await person('flaky', { publicMetadata: { role: 'admin' } });
      clerk.script.set(`GET /v1/users/${admin}`, [{ status: 500, body: { errors: [{ code: 'internal_error', message: 'boom' }] } }]);
      const down = await call(admin, 'GET', '/admin/overview');
      assert.equal(down.status, 503);
      assert.equal(down.body.error.code, 'service_unavailable');

      clerk.script.set(`GET /v1/users/${admin}`, [{ status: 429, body: { errors: [{ code: 'rate_limit_exceeded', message: 'slow down' }] }, headers: { 'retry-after': '1' } }]);
      assert.equal((await call(admin, 'GET', '/admin/overview')).status, 503, 'throttled by Clerk: denied, not granted');

      assert.equal((await call(admin, 'GET', '/admin/overview')).status, 200, 'recovers as soon as Clerk answers');
    });
  });

  describe('subscription plans, end to end', () => {
    const key = `pro-${suffix}`;
    let adminToken = '';
    let planId = '';
    let firstPriceId = '';
    let owner: Awaited<ReturnType<typeof kit.tenant>>;
    let subscriber: Awaited<ReturnType<typeof kit.tenant>>;

    const asAdmin = (method: string, path: string, options: { body?: unknown; headers?: Record<string, string> } = {}) => call(adminToken, method, path, options);
    const asTenant = (tenant: typeof owner, method: string, path: string, body?: unknown) =>
      call(tenant.user.clerkUserId, method, path, { body, headers: { 'x-tenant-id': tenant.tenant.id } });
    const billingOf = async (tenant: typeof owner) => (await asTenant(tenant, 'GET', '/billing')).body as { enabled: boolean; plans: { key: string; monthlyPriceCents: number; feeBps: number; trialDays: number; purchasable: boolean; description: string | null }[]; currentPlan: { key: string; monthlyPriceCents: number } };

    before(async () => {
      adminToken = await person('planadmin', { publicMetadata: { role: 'admin' } });
      owner = await kit.tenant('Loja Planos');
      subscriber = await kit.tenant('Loja Assinante');
    });

    it('lets only the admin create a paid plan; Stripe gets a product and a monthly BRL price; the call is idempotent', async () => {
      const body = { key, name: 'Pro', description: 'Para crescer', feeBps: 150, limits: limitsFixture({ stores: 3, members: 5, channels: 2, aiRepliesPerMonth: 1_000 }), trialDays: 14, sortOrder: 5, monthlyPriceCents: 19_900 };
      assert.equal((await call(await person('tenantuser'), 'POST', '/admin/billing/plans', { body })).status, 404);
      assert.equal((await call(null, 'POST', '/admin/billing/plans', { body })).status, 401);
      assert.equal((await asAdmin('POST', '/admin/billing/plans', { body: { ...body, key: 'Bad Key' } })).status, 400);
      assert.equal((await asAdmin('POST', '/admin/billing/plans', { body: { ...body, limits: { stores: 3, members: 5 } } })).status, 400, 'every limit must be stated: an omission can never mean unlimited');
      assert.equal((await asAdmin('POST', '/admin/billing/plans', { body: { ...body, stripePriceId: 'price_x' } })).status, 400, 'a new price or an existing one, never both');
      assert.equal((await asAdmin('POST', '/admin/billing/plans', { body: { ...body, extra: 1 } })).status, 400);

      const created = await asAdmin('POST', '/admin/billing/plans', { body, headers: { 'idempotency-key': `create-${suffix}` } });
      assert.equal(created.status, 201);
      planId = created.body.id as string;
      assert.deepEqual([created.body.key, created.body.status, created.body.isDefault, created.body.trialDays, created.body.subscribers], [key, 'active', false, 14, 0]);
      assert.equal(created.body.prices.length, 1);
      assert.deepEqual([created.body.prices[0].amountCents, created.body.prices[0].status], [19_900, 'current']);
      firstPriceId = created.body.prices[0].stripePriceId as string;
      const price = stripe.prices.get(firstPriceId)!;
      assert.deepEqual([price.unit_amount, price.currency, price.recurring?.interval, price.recurring?.interval_count, price.product], [19_900, 'brl', 'month', 1, created.body.stripeProductId]);

      const objects = stripe.requests.length;
      const replay = await asAdmin('POST', '/admin/billing/plans', { body, headers: { 'idempotency-key': `create-${suffix}` } });
      assert.equal(replay.status, 201);
      assert.equal(replay.headers.get('idempotent-replayed'), 'true');
      assert.equal(replay.body.id, planId);
      assert.equal(stripe.requests.length, objects, 'a replay touches nothing');
      assert.equal((await asAdmin('POST', '/admin/billing/plans', { body })).status, 409, 'the key is unique');
    });

    it('lists the plan to tenants (price, fee, limits, trial, description) and starts checkout on its price with its trial', async () => {
      const billing = await billingOf(owner);
      assert.equal(billing.enabled, true);
      const listed = billing.plans.find((plan) => plan.key === key)!;
      assert.deepEqual([listed.monthlyPriceCents, listed.feeBps, listed.trialDays, listed.purchasable, listed.description], [19_900, 150, 14, true, 'Para crescer']);
      assert.ok(billing.plans.some((plan) => plan.key === 'default' && !plan.purchasable), 'the default plan is listed but not sold');
      assert.equal(billing.currentPlan.key, 'default');

      const checkout = await asTenant(owner, 'POST', '/billing/checkout', { planKey: key });
      assert.equal(checkout.status, 200);
      const session = stripe.requestsTo('POST', '/v1/checkout/sessions').at(-1)!;
      assert.equal(session.form['line_items[0][price]'], firstPriceId);
      assert.equal(session.form['subscription_data[trial_period_days]'], '14');
      assert.equal((await asTenant(owner, 'POST', '/billing/checkout', { planKey: 'default' })).status, 400, 'the default plan is not sold');
      assert.equal((await asTenant(owner, 'POST', '/billing/checkout', { planKey: 'nope' })).status, 400);
    });

    it('changes the price: a new Stripe price is current, the old one retired and archived, subscribers keep theirs and their plan', async () => {
      await kit.db.run(subscriber.tenant.id, async () => {
        const now = new Date();
        await new DrizzleSubscriptionRepository(kit.db).insertIfAbsent({
          id: randomUUID(), tenantId: subscriber.tenant.id, stripeCustomerId: `cus_sub_${suffix}`, stripeSubscriptionId: `sub_${suffix}`, planKey: key, stripePriceId: firstPriceId, status: 'active', currency: 'brl',
          startedAt: now, currentPeriodStart: now, currentPeriodEnd: now, cancelAtPeriodEnd: false, finalSettledAt: null, createdAt: now, updatedAt: now,
        });
      });
      assert.equal((await asAdmin('GET', `/admin/billing/plans/${planId}`)).body.subscribers, 1);

      const changed = await asAdmin('POST', `/admin/billing/plans/${planId}/price`, { body: { monthlyPriceCents: 24_900 } });
      assert.equal(changed.status, 200);
      assert.deepEqual([changed.body.subscribersOnRetiredPrices, changed.body.portalSync], [1, 'done']);
      const prices = changed.body.plan.prices as { stripePriceId: string; amountCents: number; status: string; subscribers: number }[];
      assert.deepEqual(prices.map((price) => [price.amountCents, price.status, price.subscribers]), [[24_900, 'current', 0], [19_900, 'retired', 1]]);
      const newPriceId = prices[0]!.stripePriceId;
      assert.notEqual(newPriceId, firstPriceId);
      assert.equal(stripe.prices.get(firstPriceId)!.active, false, 'the old Stripe price no longer sells');
      assert.equal(stripe.prices.get(newPriceId)!.active, true);
      assert.deepEqual(stripe.portalProducts, [{ product: changed.body.plan.stripeProductId, prices: [newPriceId] }], 'the portal may switch to the new price');
      assert.equal((await asAdmin('POST', `/admin/billing/plans/${planId}/price`, { body: { monthlyPriceCents: 24_900 } })).status, 409);

      // Subscribers stay on the plan and the price they have; new tenants pay and check out at the new one
      const grandfathered = await billingOf(subscriber);
      assert.deepEqual([grandfathered.currentPlan.key, grandfathered.currentPlan.monthlyPriceCents], [key, 19_900]);
      assert.equal((await billingOf(owner)).plans.find((plan) => plan.key === key)!.monthlyPriceCents, 24_900);
      await asTenant(owner, 'POST', '/billing/checkout', { planKey: key });
      assert.equal(stripe.requestsTo('POST', '/v1/checkout/sessions').at(-1)!.form['line_items[0][price]'], newPriceId);
    });

    it('edits take effect at once in this instance; the key is immutable', async () => {
      const edited = await asAdmin('PATCH', `/admin/billing/plans/${planId}`, { body: { feeBps: 200, limits: limitsFixture({ stores: 1 }), name: 'Pro+' } });
      assert.equal(edited.status, 200);
      assert.deepEqual([edited.body.feeBps, edited.body.limits, edited.body.name], [200, limitsFixture({ stores: 1 }), 'Pro+']);
      const view = (await billingOf(owner)).plans.find((plan) => plan.key === key)!;
      assert.equal(view.feeBps, 200);
      assert.equal((await asAdmin('PATCH', `/admin/billing/plans/${planId}`, { body: { key: 'renamed' } })).status, 400);
      assert.equal((await asAdmin('PATCH', `/admin/billing/plans/${planId}`, { body: {} })).status, 400);
      assert.equal((await asAdmin('PATCH', `/admin/billing/plans/${randomUUID()}`, { body: { feeBps: 1 } })).status, 404);
    });

    it('archives: hidden and refused for new subscribers, still served to those on it; the default plan cannot be archived; nothing is deleted', async () => {
      const archived = await asAdmin('POST', `/admin/billing/plans/${planId}/archive`);
      assert.equal(archived.status, 200);
      assert.equal(archived.body.status, 'archived');
      assert.equal(archived.body.subscribers, 1);
      assert.ok(!(await billingOf(owner)).plans.some((plan) => plan.key === key));
      assert.ok((await billingOf(subscriber)).plans.some((plan) => plan.key === key), 'the subscriber still sees their own plan');
      assert.equal((await asTenant(owner, 'POST', '/billing/checkout', { planKey: key })).status, 400);
      assert.equal((await asAdmin('POST', `/admin/billing/plans/${planId}/archive`)).status, 409);
      assert.equal((await asAdmin('POST', `/admin/billing/plans/${planId}/price`, { body: { monthlyPriceCents: 30_000 } })).status, 422);

      const all = await asAdmin('GET', '/admin/billing/plans');
      assert.equal(all.status, 200);
      assert.equal(Number(all.headers.get('x-total-count')), all.body.length);
      const defaultPlan = (all.body as { id: string; isDefault: boolean }[]).find((plan) => plan.isDefault)!;
      assert.equal((await asAdmin('POST', `/admin/billing/plans/${defaultPlan.id}/archive`)).status, 422);
      assert.equal((await asAdmin('POST', `/admin/billing/plans/${defaultPlan.id}/price`, { body: { monthlyPriceCents: 1_000 } })).status, 422);
      assert.equal((await asAdmin('PATCH', `/admin/billing/plans/${defaultPlan.id}`, { body: { trialDays: 7 } })).status, 422, 'the default plan has no trial');

      const unarchived = await asAdmin('POST', `/admin/billing/plans/${planId}/unarchive`);
      assert.equal(unarchived.body.status, 'active');
      assert.ok((await billingOf(owner)).plans.some((plan) => plan.key === key));
    });

    it('adopts an existing Stripe price (amount read from Stripe) and reports a manual portal step when Stripe has no portal configuration', async () => {
      const adopted = `price_adopt${suffix}`;
      stripe.addPrice({ id: adopted, amountCents: 4_900, product: 'prod_adopted' });
      stripe.addPrice({ id: `price_year${suffix}`, amountCents: 4_900, interval: 'year' });
      const bad = await asAdmin('POST', '/admin/billing/plans', { body: { key: `year-${suffix}`, name: 'Anual', feeBps: 0, limits: limitsFixture(), stripePriceId: `price_year${suffix}` } });
      assert.equal(bad.status, 400, 'a yearly price cannot back a monthly plan');
      const created = await asAdmin('POST', '/admin/billing/plans', { body: { key: `adopt-${suffix}`, name: 'Adotado', feeBps: 0, limits: limitsFixture(), stripePriceId: adopted } });
      assert.equal(created.status, 201);
      assert.deepEqual([created.body.prices[0].amountCents, created.body.stripeProductId], [4_900, 'prod_adopted']);
      assert.equal((await asAdmin('POST', '/admin/billing/plans', { body: { key: `adopt2-${suffix}`, name: 'Duplicado', feeBps: 0, limits: limitsFixture(), stripePriceId: adopted } })).status, 409);

      stripe.portalConfigurationEnabled = false;
      const changed = await asAdmin('POST', `/admin/billing/plans/${created.body.id}/price`, { body: { monthlyPriceCents: 5_900 } });
      assert.equal(changed.status, 200);
      assert.equal(changed.body.portalSync, 'manual');
    });

    it('audits every write as the platform admin, in the cross-tenant trail', async () => {
      const trail = await asAdmin('GET', '/admin/audit-logs?action=admin.billing.plan&limit=200');
      assert.equal(trail.status, 200);
      const mine = (trail.body as { action: string; actorType: string; entityId: string; tenantId: string | null }[]).filter((row) => row.entityId === planId);
      assert.deepEqual(
        mine.map((row) => row.action).sort(),
        ['admin.billing.plan.archived', 'admin.billing.plan.created', 'admin.billing.plan.price_changed', 'admin.billing.plan.unarchived', 'admin.billing.plan.updated'],
      );
      assert.ok(mine.every((row) => row.actorType === 'platform_admin' && row.tenantId === null));
    });
  });
});
