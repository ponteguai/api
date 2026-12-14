import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { eq, sql } from 'drizzle-orm';
import { importBillingPlans } from '../../../cli/billing-import-plans';
import { ConflictError } from '../../../shared/domain/errors';
import { requestContext } from '../../../shared/infrastructure/observability/request-context';
import * as schema from '../../../shared/infrastructure/persistence/schema';
import { causedBy, createSeedKit } from '../../../shared/infrastructure/persistence/testing/seed';
import { DrizzleAuditLogger } from '../../audit/infrastructure/drizzle-audit';
import { ArchiveAdminPlan, ChangeAdminPlanPrice, CreateAdminPlan, ListAdminPlans, UpdateAdminPlan } from '../application/plan-admin-use-cases';
import { NO_LIMITS } from '../domain/plans';
import { limitsFixture } from './testing/in-memory-plans';
import { createDrizzlePlanCatalog, DrizzlePlanRepository } from './drizzle-plan-repository';
import { DrizzleSubscriptionRepository } from './drizzle-repositories';
import { FakeBillingGateway } from './testing/fake-billing-gateway';

const url = process.env.TEST_DATABASE_URL;

class Rollback extends Error {}

describe('billing plans against a migrated database', { skip: url ? false : 'TEST_DATABASE_URL is not set' }, () => {
  let kit: ReturnType<typeof createSeedKit>;
  let db: ReturnType<typeof createSeedKit>['db'];
  let plans: DrizzlePlanRepository;
  let audit: DrizzleAuditLogger;
  const admin = { type: 'platform_admin' as const, id: 'user_platform_admin', label: 'Platform Admin' };

  before(() => {
    kit = createSeedKit(url!);
    db = kit.db;
    plans = new DrizzlePlanRepository(db);
    audit = new DrizzleAuditLogger(db, db);
  });
  after(() => kit.close());

  /** Everything runs in one transaction that is rolled back: the suites share a database and the seeded default plan. */
  const rolledBackAs = async <T>(scope: 'system' | { tenantId: string }, work: () => Promise<T>): Promise<T> => {
    let result: T | undefined;
    const body = async () => {
      result = await requestContext.run({ requestId: 'req-plans-0001', actor: admin }, work);
      throw new Rollback();
    };
    try {
      await (scope === 'system' ? db.runAsSystem(body) : db.run(scope.tenantId, body));
    } catch (error) {
      if (!(error instanceof Rollback)) throw error;
    }
    return result as T;
  };
  const asSystem = <T>(work: () => Promise<T>) => rolledBackAs('system', work);
  const exec = (statement: ReturnType<typeof sql>) => db.tx.execute(statement);
  const suffix = () => randomUUID().slice(0, 8);

  describe('the migration', () => {
    it('seeds exactly one default plan: free, unlimited, no trial, active', async () => {
      const rows = (await kit.pool.query('select key, name, fee_bps, limits, trial_days, status, is_default from billing_plans where is_default')).rows;
      assert.equal(rows.length, 1);
      assert.equal(rows[0].key, 'default');
      assert.equal(rows[0].status, 'active');
      assert.equal(rows[0].trial_days, 0);
      assert.deepEqual(rows[0].limits, NO_LIMITS);
    });

    it('keeps the default plan invariants: one default, never priced, never archived, no trial, key and flag fixed', async () => {
      await asSystem(() =>
        assert.rejects(exec(sql`insert into billing_plans (key, name, is_default) values (${`d-${suffix()}`}, 'Other', true)`), causedBy(/billing_plans_one_default/)),
      );
      await asSystem(() => assert.rejects(exec(sql`update billing_plans set status = 'archived' where is_default`), causedBy(/billing_plans_default_active/)));
      await asSystem(() => assert.rejects(exec(sql`update billing_plans set trial_days = 7 where is_default`), causedBy(/billing_plans_default_free/)));
      await asSystem(() => assert.rejects(exec(sql`update billing_plans set key = 'renamed' where is_default`), causedBy(/a plan key never changes/)));
      await asSystem(() => assert.rejects(exec(sql`update billing_plans set is_default = false where is_default`), causedBy(/the default plan flag never changes/)));
      await asSystem(() =>
        assert.rejects(
          exec(sql`insert into billing_plan_prices (plan_id, stripe_price_id, amount_cents) select id, ${`price_${suffix()}`}, 1000 from billing_plans where is_default`),
          causedBy(/the default plan has no price/),
        ),
      );
    });

    it('validates plans and prices: key shape, fee range, limits shape, one current price, immutable prices, BRL monthly only', async () => {
      const key = `p-${suffix()}`;
      const plan = (extra = '') => sql.raw(`insert into billing_plans (key, name${extra ? ', ' + extra.split('|')[0] : ''}) values ('${key}', 'P'${extra ? ', ' + extra.split('|')[1] : ''}) returning id`);
      await asSystem(() => assert.rejects(exec(sql`insert into billing_plans (key, name) values ('Bad Key', 'P')`), causedBy(/check constraint/)));
      await asSystem(() => assert.rejects(exec(plan('fee_bps|10001')), causedBy(/check constraint/)));
      const allLimits = `"stores": 1, "members": 2, "channels": 1, "agents": 1, "aiRepliesPerMonth": 100`;
      await asSystem(() => assert.rejects(exec(plan(`limits|'{${allLimits}, "seats": 3}'::jsonb`)), causedBy(/billing_plans_limits_shape/)));
      await asSystem(() => assert.rejects(exec(plan(`limits|'{"stores": "many", "members": null, "channels": null, "agents": null, "aiRepliesPerMonth": null}'::jsonb`)), causedBy(/billing_plans_limits_shape/)));
      await asSystem(() => assert.rejects(exec(plan(`limits|'{"stores": 1, "members": 2}'::jsonb`)), causedBy(/billing_plans_limits_shape/)));
      await asSystem(() => assert.rejects(exec(plan(`limits|'{"stores": 1, "members": 2, "channels": null, "agents": null, "aiRepliesPerMonth": "lots"}'::jsonb`)), causedBy(/billing_plans_limits_shape/)));
      await asSystem(() => assert.rejects(exec(plan(`limits|'{${allLimits}, "designRunsPerMonth": 10}'::jsonb`)), causedBy(/billing_plans_limits_shape/), 'the retired design limit is not accepted any more'));
      await asSystem(() => assert.rejects(exec(plan('trial_days|91')), causedBy(/check constraint/)));

      await asSystem(async () => {
        const id = ((await exec(plan())).rows[0] as { id: string }).id;
        const price = (priceId: string, extra = '') => sql.raw(`insert into billing_plan_prices (plan_id, stripe_price_id, amount_cents${extra ? ', ' + extra.split('|')[0] : ''}) values ('${id}', '${priceId}', 1000${extra ? ', ' + extra.split('|')[1] : ''})`);
        await exec(price(`price_${suffix()}`));
        await exec(sql`savepoint two`);
        await assert.rejects(exec(price(`price_${suffix()}`)), causedBy(/billing_plan_prices_one_current/));
        await exec(sql`rollback to savepoint two`);
        await assert.rejects(exec(sql.raw(`insert into billing_plan_prices (plan_id, stripe_price_id, amount_cents) values ('${id}', 'not-a-price', 1000)`)), causedBy(/check constraint/));
      });
      await asSystem(async () => {
        const id = ((await exec(plan())).rows[0] as { id: string }).id;
        await assert.rejects(exec(sql.raw(`insert into billing_plan_prices (plan_id, stripe_price_id, amount_cents) values ('${id}', 'price_${suffix()}', 0)`)), causedBy(/check constraint/));
      });
      await asSystem(async () => {
        const id = ((await exec(plan())).rows[0] as { id: string }).id;
        const priceId = `price_${suffix()}`;
        await exec(sql.raw(`insert into billing_plan_prices (plan_id, stripe_price_id, amount_cents) values ('${id}', '${priceId}', 1000)`));
        await assert.rejects(exec(sql.raw(`update billing_plan_prices set amount_cents = 2000 where stripe_price_id = '${priceId}'`)), causedBy(/a plan price can only be retired/));
      });
      await asSystem(async () => {
        const id = ((await exec(plan())).rows[0] as { id: string }).id;
        const priceId = `price_${suffix()}`;
        await exec(sql.raw(`insert into billing_plan_prices (plan_id, stripe_price_id, amount_cents) values ('${id}', '${priceId}', 1000)`));
        await exec(sql.raw(`update billing_plan_prices set status = 'retired', retired_at = now() where stripe_price_id = '${priceId}'`));
        await assert.rejects(exec(sql.raw(`update billing_plan_prices set status = 'current', retired_at = null where stripe_price_id = '${priceId}'`)), causedBy(/a plan price can only be retired/));
      });
    });
  });

  describe('row-level security: everyone reads, only the platform scope writes, nobody deletes', () => {
    it('lets a tenant read plans and prices but refuse every write', async () => {
      const { tenant } = await kit.tenant('Loja Plans RLS');
      const inTenant = <T>(work: () => Promise<T>) => rolledBackAs({ tenantId: tenant.id }, work);
      const readable = await inTenant(async () => Number(((await exec(sql`select count(*)::int as n from billing_plans`)).rows[0] as { n: number }).n));
      assert.ok(readable >= 1);

      await assert.rejects(inTenant(() => exec(sql`insert into billing_plans (key, name) values (${`t-${suffix()}`}, 'Mine')`)), causedBy(/row-level security/));
      await assert.rejects(
        inTenant(() => exec(sql`insert into billing_plan_prices (plan_id, stripe_price_id, amount_cents) select id, ${`price_${suffix()}`}, 100 from billing_plans limit 1`)),
        causedBy(/row-level security|the default plan has no price/),
      );
      const touched = await inTenant(async () => {
        const result = await exec(sql`update billing_plans set fee_bps = 9999 where is_default`);
        const after = (await exec(sql`select fee_bps from billing_plans where is_default`)).rows[0] as { fee_bps: number };
        return { rowCount: result.rowCount, fee: after.fee_bps };
      });
      assert.equal(touched.rowCount, 0, 'the policy hides every row from an update');
      assert.notEqual(touched.fee, 9999);
      assert.equal((await kit.pool.query(`update billing_plans set fee_bps = 9999 where is_default`)).rowCount, 0, 'no scope at all: same');
      await assert.rejects(kit.pool.query(`insert into billing_plans (key, name) values ('nope-${suffix()}', 'Nope')`), /row-level security/);
    });

    it('never lets the runtime role delete or truncate plans or prices', async () => {
      await asSystem(() => assert.rejects(exec(sql`delete from billing_plans where not is_default`), causedBy(/permission denied/)));
      await asSystem(() => assert.rejects(exec(sql`delete from billing_plan_prices`), causedBy(/permission denied/)));
      await assert.rejects(kit.pool.query('truncate billing_plans'), /permission denied/);
    });
  });

  describe('plan management through the real repository, audit logger and catalog', () => {
    const build = (stripe: FakeBillingGateway, ttlMs = 600_000) => {
      const catalog = createDrizzlePlanCatalog(db, plans, ttlMs);
      return {
        catalog,
        create: new CreateAdminPlan(db, plans, catalog, stripe.gateway, audit),
        update: new UpdateAdminPlan(db, plans, catalog, audit),
        price: new ChangeAdminPlanPrice(db, plans, catalog, stripe.gateway, audit),
        archive: new ArchiveAdminPlan(db, plans, catalog, audit),
        list: new ListAdminPlans(db, plans),
      };
    };
    const auditRows = async (entityId: string) =>
      (await db.tx.select().from(schema.auditLogs).where(eq(schema.auditLogs.entityId, entityId))).sort((a, b) => a.action.localeCompare(b.action));

    it('creates, edits, reprices and archives a plan; keeps old subscribers on the retired price; audits every write as the platform admin', async () => {
      const key = `pro-${suffix()}`;
      // A subscriber that already pays the first price, committed beforehand (the plan itself only exists inside the rolled back transaction)
      const { tenant } = await kit.tenant('Loja Assinante');
      const stripe = new FakeBillingGateway();
      const firstPrice = `price_first${suffix()}`;
      stripe.prices.set(firstPrice, { id: firstPrice, productId: 'prod_pro', active: true, currency: 'brl', amountCents: 19_900, interval: 'month', intervalCount: 1 });
      const now = new Date();
      await db.run(tenant.id, async () => {
        const subscriptions = new DrizzleSubscriptionRepository(db);
        await subscriptions.insertIfAbsent({
          id: randomUUID(), tenantId: tenant.id, stripeCustomerId: `cus_${suffix()}`, stripeSubscriptionId: `sub_${suffix()}`, planKey: key, stripePriceId: firstPrice, status: 'active', currency: 'brl',
          startedAt: now, currentPeriodStart: now, currentPeriodEnd: now, cancelAtPeriodEnd: false, finalSettledAt: null, createdAt: now, updatedAt: now,
        });
      });

      await asSystem(async () => {
        const app = build(stripe);
        const { plan } = await app.create.execute({ key, name: 'Pro', feeBps: 100, limits: limitsFixture({ stores: 5, members: 10 }), trialDays: 14, stripePriceId: firstPrice });
        assert.deepEqual([plan.status, plan.isDefault, plan.trialDays, plan.subscribers], ['active', false, 14, 1]);
        assert.equal(plan.prices[0]!.subscribers, 1);
        await assert.rejects(app.create.execute({ key, name: 'Again', feeBps: 0, limits: NO_LIMITS, monthlyPriceCents: 5_000 }), ConflictError);
        await assert.rejects(app.create.execute({ key: `${key}-2`, name: 'Same price', feeBps: 0, limits: NO_LIMITS, stripePriceId: firstPrice }), ConflictError);

        // The catalog sees the write at once (invalidated), whatever the TTL
        assert.equal((await app.catalog.getByKey(key))?.feeBps, 100);
        await app.update.execute(plan.id, { feeBps: 250, limits: limitsFixture({ stores: 2, members: 10, aiRepliesPerMonth: 500 }) });
        assert.equal((await app.catalog.getByKey(key))?.feeBps, 250, 'fee edit visible immediately in this instance');
        assert.equal((await app.catalog.getByKey(key))?.limits.aiRepliesPerMonth, 500, 'the new limits round-trip through the database');

        const changed = await app.price.execute(plan.id, { monthlyPriceCents: 24_900 });
        assert.equal(changed.subscribersOnRetiredPrices, 1);
        assert.equal(changed.portalSync, 'done');
        assert.deepEqual(changed.plan.prices.map((price) => [price.amountCents, price.status, price.subscribers]), [[24_900, 'current', 0], [19_900, 'retired', 1]]);
        assert.equal((await app.catalog.resolveByStripePriceId(firstPrice))?.key, key, 'the grandfathered price still resolves to the plan');
        assert.equal((await app.catalog.resolveByStripePriceId(changed.plan.prices[0]!.stripePriceId))?.key, key);
        assert.deepEqual(stripe.deactivated, [firstPrice]);

        const archived = await app.archive.execute(plan.id);
        assert.equal(archived.status, 'archived');
        assert.equal(archived.subscribers, 1, 'archived plans keep their subscribers');
        assert.equal((await app.catalog.resolveByStripePriceId(firstPrice))?.status, 'archived');
        assert.ok(!(await app.catalog.listActive()).some((candidate) => candidate.key === key));

        const listed = await app.list.execute();
        assert.ok(listed.items.some((item) => item.key === key));
        assert.equal(listed.items.filter((item) => item.isDefault).length, 1);

        const rows = await auditRows(plan.id);
        assert.deepEqual(rows.map((row) => row.action), ['admin.billing.plan.archived', 'admin.billing.plan.created', 'admin.billing.plan.price_changed', 'admin.billing.plan.updated']);
        assert.ok(rows.every((row) => row.actorType === 'platform_admin' && row.actorId === 'user_platform_admin' && row.tenantId === null && row.requestId === 'req-plans-0001'));
        const updated = rows.find((row) => row.action === 'admin.billing.plan.updated')!;
        assert.deepEqual(updated.changes, { feeBps: { before: 100, after: 250 }, limitsStores: { before: 5, after: 2 }, limitsAiRepliesPerMonth: { before: null, after: 500 } });
      });
    });

    it('loads the catalog inside a tenant scope and outside any scope, and shares one view after invalidation', async () => {
      const { tenant } = await kit.tenant('Loja Catalog');
      const catalog = createDrizzlePlanCatalog(db, plans, 600_000);
      assert.equal((await catalog.getDefault()).key, 'default', 'no scope: a system scope is opened for the read');
      const inTenant = await db.run(tenant.id, async () => {
        catalog.invalidate();
        return (await catalog.list()).map((plan) => plan.key);
      });
      assert.ok(inTenant.includes('default'));
    });

    it('refuses to create a plan without Stripe configured and leaves nothing behind', async () => {
      const catalog = createDrizzlePlanCatalog(db, plans);
      const key = `nostripe-${suffix()}`;
      await asSystem(async () => {
        const create = new CreateAdminPlan(db, plans, catalog, null, audit);
        await assert.rejects(create.execute({ key, name: 'X', feeBps: 0, limits: NO_LIMITS, monthlyPriceCents: 5_000 }), { code: 'billing_not_configured' });
        assert.equal(await plans.findByKey(key), null);
      });
    });
  });

  describe('billing:import-plans', () => {
    it('loads the old BILLING_PLANS shape once: the default plan is filled, paid plans adopted, a rerun and edits are left alone', async () => {
      const pro = `imp-${suffix()}`;
      const proPrice = `price_imp${suffix()}`;
      const stripe = new FakeBillingGateway();
      stripe.prices.set(proPrice, { id: proPrice, productId: 'prod_imp', active: true, currency: 'brl', amountCents: 19_900, interval: 'month', intervalCount: 1 });
      const legacy = [
        { key: 'free', name: 'Free', monthlyPriceCents: 0, stripePriceId: null, feeBps: 300, limits: limitsFixture({ stores: 1, members: 2 }) },
        { key: pro, name: 'Pro', monthlyPriceCents: 19_900, stripePriceId: proPrice, feeBps: 100, limits: limitsFixture({ stores: 5 }) },
      ];

      await asSystem(async () => {
        const dry = await importBillingPlans(db, plans, stripe.gateway, audit, legacy, { dryRun: true, trialDays: 14 });
        assert.deepEqual([dry.created, dry.updated.length], [[pro], 1]);
        assert.equal(await plans.findByKey(pro), null, 'a dry run writes nothing');

        const first = await importBillingPlans(db, plans, stripe.gateway, audit, legacy, { dryRun: false, trialDays: 14 });
        assert.deepEqual([first.created, first.updated], [[pro], ['default (from "free")']]);
        const imported = (await plans.findByKey(pro))!;
        assert.deepEqual([imported.trialDays, imported.feeBps, imported.prices.map((price) => [price.stripePriceId, price.amountCents, price.status])], [14, 100, [[proPrice, 19_900, 'current']]]);
        assert.deepEqual([(await plans.findByKey('default'))!.feeBps, (await plans.findByKey('default'))!.limits], [300, limitsFixture({ stores: 1, members: 2 })]);

        const second = await importBillingPlans(db, plans, stripe.gateway, audit, legacy, { dryRun: false, trialDays: 14 });
        assert.deepEqual([second.created, second.updated], [[], []], 'idempotent by plan key');
        assert.equal((await db.tx.select().from(schema.billingPlans).where(eq(schema.billingPlans.key, pro))).length, 1);

        await plans.update(imported.id, { feeBps: 777 }, new Date());
        const third = await importBillingPlans(db, plans, stripe.gateway, audit, legacy, { dryRun: false, trialDays: 14 });
        assert.deepEqual(third.created, []);
        assert.equal((await plans.findByKey(pro))!.feeBps, 777, 'a later admin edit is never undone');

        const rows = await db.tx.select().from(schema.auditLogs).where(eq(schema.auditLogs.entityId, imported.id));
        assert.deepEqual(rows.map((row) => row.action), ['admin.billing.plan.created']);
      });
    });

    it('validates the prices against Stripe when it is configured and refuses a price of another plan', async () => {
      const stripe = new FakeBillingGateway();
      const key = `imp-${suffix()}`;
      const legacy = (priceId: string) => [
        { key: 'free', name: 'Free', monthlyPriceCents: 0, stripePriceId: null, feeBps: 0, limits: NO_LIMITS },
        { key, name: 'Pro', monthlyPriceCents: 1_000, stripePriceId: priceId, feeBps: 0, limits: NO_LIMITS },
      ];
      await asSystem(() => assert.rejects(importBillingPlans(db, plans, stripe.gateway, audit, legacy('price_unknown123'), { dryRun: false, trialDays: 0 }), /Stripe has no price/));
      const taken = `price_taken${suffix()}`;
      stripe.prices.set(taken, { id: taken, productId: 'prod_t', active: true, currency: 'brl', amountCents: 1_000, interval: 'month', intervalCount: 1 });
      await asSystem(async () => {
        await importBillingPlans(db, plans, stripe.gateway, audit, legacy(taken), { dryRun: false, trialDays: 0 });
        const other = legacy(taken);
        other[1] = { ...other[1]!, key: `${key}-b` };
        await assert.rejects(importBillingPlans(db, plans, stripe.gateway, audit, other, { dryRun: false, trialDays: 0 }), /already belongs to the plan/);
      });
    });
  });
});
