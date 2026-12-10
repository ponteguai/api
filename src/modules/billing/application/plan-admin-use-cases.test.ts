import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BillingNotConfiguredError, BusinessRuleError, ConflictError, NotFoundError, ValidationError } from '../../../shared/domain/errors';
import type { AuditEntry } from '../../audit/domain/audit';
import { limitsFixture, planFixture, priceFixture, testCatalog } from '../infrastructure/testing/in-memory-plans';
import { CachedPlanCatalog } from './plan-catalog';
import {
  ArchiveAdminPlan,
  ChangeAdminPlanPrice,
  CreateAdminPlan,
  GetAdminPlan,
  ListAdminPlans,
  UnarchiveAdminPlan,
  UpdateAdminPlan,
  assertSellablePrice,
  parseIdempotencyKey,
} from './plan-admin-use-cases';
import { FakeBillingGateway } from '../infrastructure/testing/fake-billing-gateway';
import type { StripePriceView } from './ports';

const runner = {
  run: <T>(_tenantId: string, work: () => Promise<T>) => work(),
  runAsUser: <T>(_userId: string, work: () => Promise<T>) => work(),
  runAsSystem: <T>(work: () => Promise<T>) => work(),
};

function setup(options: { stripe?: boolean } = {}) {
  const store = testCatalog([planFixture('default', { isDefault: true, name: 'Padrão' }), planFixture('pro', { name: 'Pro', feeBps: 100, stripeProductId: 'prod_pro', prices: [priceFixture('price_pro', 19_900)] })]);
  const stripe = new FakeBillingGateway();
  const gateway = options.stripe === false ? null : stripe.gateway;
  const audit: AuditEntry[] = [];
  const logger = { record: async (entry: AuditEntry) => void audit.push(entry), recordDetached: async () => undefined };
  const logs: string[] = [];
  const now = new Date('2026-07-01T12:00:00Z');
  let ids = 0;
  const clock = { newId: () => `00000000-0000-4000-8000-${String(++ids).padStart(12, '0')}`, now: () => now };
  const { repository, catalog } = store;
  return {
    repository,
    catalog,
    stripe,
    audit,
    logs,
    list: new ListAdminPlans(runner, repository),
    get: new GetAdminPlan(runner, repository),
    create: new CreateAdminPlan(runner, repository, catalog, gateway, logger, (message) => logs.push(message), clock),
    update: new UpdateAdminPlan(runner, repository, catalog, logger, () => now),
    price: new ChangeAdminPlanPrice(runner, repository, catalog, gateway, logger, (message) => logs.push(message), clock),
    archive: new ArchiveAdminPlan(runner, repository, catalog, logger, () => now),
    unarchive: new UnarchiveAdminPlan(runner, repository, catalog, logger, () => now),
  };
}

const newPlan = { key: 'scale', name: 'Scale', feeBps: 50, limits: limitsFixture({ members: 20, channels: 3, aiRepliesPerMonth: 2_000 }), monthlyPriceCents: 79_900 };

describe('creating a plan', () => {
  it('creates the Stripe product and a monthly price, then the plan, and audits it', async () => {
    const s = setup();
    const { plan, replayed } = await s.create.execute(newPlan);

    assert.equal(replayed, false);
    assert.deepEqual([plan.key, plan.status, plan.isDefault, plan.trialDays, plan.sortOrder, plan.subscribers], ['scale', 'active', false, 0, 0, 0]);
    assert.equal(plan.prices.length, 1);
    assert.deepEqual([plan.prices[0]!.amountCents, plan.prices[0]!.status], [79_900, 'current']);
    assert.equal(plan.stripeProductId, s.stripe.products[0]);
    assert.equal((await s.catalog.getByKey('scale'))?.id, plan.id, 'the catalog was invalidated');
    assert.equal(s.audit.length, 1);
    assert.equal(s.audit[0]!.action, 'admin.billing.plan.created');
    assert.equal(s.audit[0]!.tenantId, null);
    assert.deepEqual(s.audit[0]!.changes, {
      key: { after: 'scale' }, name: { after: 'Scale' }, description: { after: null }, feeBps: { after: 50 }, limitsStores: { after: null }, limitsMembers: { after: 20 },
      limitsChannels: { after: 3 }, limitsAgents: { after: null }, limitsAiRepliesPerMonth: { after: 2_000 }, limitsDesignRunsPerMonth: { after: null },
      trialDays: { after: 0 }, sortOrder: { after: 0 }, status: { after: 'active' }, monthlyPriceCents: { after: 79_900 }, stripePriceId: { after: plan.prices[0]!.stripePriceId },
    });
  });

  it('adopts an existing Stripe price after validating it, reading the amount from Stripe', async () => {
    const s = setup();
    s.stripe.prices.set('price_existing', { id: 'price_existing', productId: 'prod_existing', active: true, currency: 'brl', amountCents: 12_300, interval: 'month', intervalCount: 1 });
    const { monthlyPriceCents: _ignored, ...base } = newPlan;
    const { plan } = await s.create.execute({ ...base, stripePriceId: 'price_existing' });

    assert.equal(plan.prices[0]!.amountCents, 12_300);
    assert.equal(plan.stripeProductId, 'prod_existing');
    assert.equal(s.stripe.products.length, 0, 'no new product');
  });

  it('refuses a Stripe price that is inactive, yearly, in another currency, unknown, or already used by a plan', async () => {
    const s = setup();
    const { monthlyPriceCents: _ignored, ...base } = newPlan;
    const view = (over: Partial<StripePriceView>): StripePriceView => ({ id: 'price_bad', productId: 'prod_1', active: true, currency: 'brl', amountCents: 5_000, interval: 'month', intervalCount: 1, ...over });
    for (const [label, price, pattern] of [
      ['inactive', view({ active: false }), /inactive/],
      ['yearly', view({ interval: 'year' }), /monthly/],
      ['every 3 months', view({ intervalCount: 3 }), /monthly/],
      ['usd', view({ currency: 'usd' }), /USD/],
      ['metered', view({ amountCents: null }), /fixed amount/],
    ] as const) {
      s.stripe.prices.set('price_bad', price);
      await assert.rejects(s.create.execute({ ...base, stripePriceId: 'price_bad' }), pattern, label);
    }
    await assert.rejects(s.create.execute({ ...base, stripePriceId: 'price_missing' }), /no price price_missing/);
    await assert.rejects(s.create.execute({ ...base, stripePriceId: 'price_pro' }), ConflictError);
    assert.equal(s.audit.length, 0);
    assert.equal(s.repository.plans.length, 2);
  });

  it('refuses a duplicate key without touching Stripe', async () => {
    const s = setup();
    await assert.rejects(s.create.execute({ ...newPlan, key: 'pro' }), ConflictError);
    assert.equal(s.stripe.products.length, 0);
  });

  it('answers billing_not_configured for a paid plan when Stripe is not configured', async () => {
    const s = setup({ stripe: false });
    await assert.rejects(s.create.execute(newPlan), BillingNotConfiguredError);
    assert.equal(s.repository.plans.length, 2);
  });

  it('leaves no row when Stripe fails, and logs the orphan ids loudly when the insert fails after Stripe worked', async () => {
    const s = setup();
    s.stripe.failCreatePrice = true;
    await assert.rejects(s.create.execute(newPlan), /Stripe rejected/);
    assert.equal(s.repository.plans.length, 2);

    s.stripe.failCreatePrice = false;
    s.repository.insert = async () => {
      throw new Error('database is down');
    };
    await assert.rejects(s.create.execute(newPlan), /database is down/);
    assert.equal(s.repository.plans.length, 2);
    assert.match(s.logs.at(-1)!, /NOT saved after Stripe succeeded \(product prod_\d+, price price_new\d+\)/);
  });

  it('is idempotent with an Idempotency-Key: a retry returns the same plan and creates nothing twice', async () => {
    const s = setup();
    const first = await s.create.execute(newPlan, 'key-12345678');
    const again = await s.create.execute(newPlan, 'key-12345678');

    assert.equal(again.replayed, true);
    assert.equal(again.plan.id, first.plan.id);
    assert.equal(s.repository.plans.length, 3);
    assert.equal(s.stripe.products.length, 1);
    assert.equal(s.audit.length, 1);
    await assert.rejects(s.create.execute(newPlan, 'another-key-1'), ConflictError, 'another key for the same plan key conflicts');
  });

  it('validates the Idempotency-Key header', () => {
    assert.equal(parseIdempotencyKey(undefined), null);
    assert.equal(parseIdempotencyKey('abcdefgh'), 'abcdefgh');
    assert.throws(() => parseIdempotencyKey('short'), ValidationError);
    assert.throws(() => parseIdempotencyKey('has spaces in it'), ValidationError);
  });

  it('assertSellablePrice returns the amount of a good price', () => {
    assert.equal(assertSellablePrice('p', { id: 'p', productId: 'x', active: true, currency: 'BRL', amountCents: 500, interval: 'month', intervalCount: 1 }), 500);
  });
});

describe('editing a plan', () => {
  it('changes only what was sent, audits before/after and refreshes the catalog', async () => {
    const s = setup();
    const pro = (await s.catalog.getByKey('pro'))!;
    const view = await s.update.execute(pro.id, { feeBps: 250, limits: limitsFixture({ stores: 3, agents: 2, aiRepliesPerMonth: 500 }), trialDays: 14 });

    assert.deepEqual([view.feeBps, view.limits, view.trialDays, view.name], [250, limitsFixture({ stores: 3, agents: 2, aiRepliesPerMonth: 500 }), 14, 'Pro']);
    assert.equal((await s.catalog.getByKey('pro'))!.feeBps, 250);
    assert.equal(s.audit[0]!.action, 'admin.billing.plan.updated');
    assert.deepEqual(s.audit[0]!.changes, {
      feeBps: { before: 100, after: 250 },
      limitsStores: { before: null, after: 3 },
      limitsAgents: { before: null, after: 2 },
      limitsAiRepliesPerMonth: { before: null, after: 500 },
      trialDays: { before: 0, after: 14 },
    });
  });

  it('writes nothing, and no audit entry, when nothing changes', async () => {
    const s = setup();
    const pro = (await s.catalog.getByKey('pro'))!;
    await s.update.execute(pro.id, { feeBps: 100 });
    assert.equal(s.audit.length, 0);
  });

  it('lets the default plan be edited, but it never has a trial', async () => {
    const s = setup();
    const def = await s.catalog.getDefault();
    const view = await s.update.execute(def.id, { feeBps: 300, limits: limitsFixture({ stores: 1, members: 2 }) });
    assert.deepEqual([view.feeBps, view.isDefault], [300, true]);
    await assert.rejects(s.update.execute(def.id, { trialDays: 7 }), BusinessRuleError);
  });

  it('answers 404 for an unknown plan and rejects a malformed id', async () => {
    const s = setup();
    await assert.rejects(s.update.execute('00000000-0000-4000-8000-0000000000ff', { feeBps: 1 }), NotFoundError);
    await assert.rejects(s.update.execute('nope', { feeBps: 1 }), ValidationError);
    await assert.rejects(s.get.execute('00000000-0000-4000-8000-0000000000ff'), NotFoundError);
  });
});

describe('changing the price', () => {
  it('creates a new Stripe price on the same product, retires the old one and keeps its subscribers on it', async () => {
    const s = setup();
    s.repository.counts = [
      { planKey: 'pro', stripePriceId: 'price_pro', count: 3 },
      { planKey: 'pro', stripePriceId: null, count: 2 }, // predates the price column: counted on the price they will keep
    ];
    const pro = (await s.catalog.getByKey('pro'))!;

    const result = await s.price.execute(pro.id, { monthlyPriceCents: 24_900 });

    assert.deepEqual(result.plan.prices.map((price) => [price.amountCents, price.status, price.subscribers]), [[24_900, 'current', 0], [19_900, 'retired', 5]]);
    assert.equal(result.subscribersOnRetiredPrices, 5);
    assert.equal(result.plan.subscribers, 5);
    assert.equal(result.portalSync, 'done');
    assert.equal(s.stripe.products.length, 0, 'the existing product is reused');
    assert.deepEqual(s.stripe.deactivated, ['price_pro']);
    assert.deepEqual(s.stripe.portalCalls, [{ productId: 'prod_pro', priceId: result.plan.prices[0]!.stripePriceId }]);
    assert.equal((await s.catalog.resolveByStripePriceId('price_pro'))!.key, 'pro', 'grandfathered subscribers still resolve');
    assert.equal(s.catalog.currentPriceOf((await s.catalog.getByKey('pro'))!)!.amountCents, 24_900);
    assert.equal(s.audit[0]!.action, 'admin.billing.plan.price_changed');
    assert.deepEqual(s.audit[0]!.changes, {
      monthlyPriceCents: { before: 19_900, after: 24_900 },
      stripePriceId: { before: 'price_pro', after: result.plan.prices[0]!.stripePriceId },
    });
  });

  it('reports portalSync: manual when the portal could not be updated, and survives a failed archive of the old price', async () => {
    const s = setup();
    s.stripe.portal = 'manual';
    s.stripe.failDeactivate = true;
    const result = await s.price.execute((await s.catalog.getByKey('pro'))!.id, { monthlyPriceCents: 20_000 });
    assert.equal(result.portalSync, 'manual');
    assert.match(s.logs[0]!, /could not archive the retired Stripe price price_pro/);
    assert.equal(result.plan.prices[0]!.status, 'current');
  });

  it('finds the product through the current price when the plan does not store it, and creates one as a last resort', async () => {
    const s = setup();
    const pro = s.repository.plans.find((plan) => plan.key === 'pro')!;
    pro.stripeProductId = null;
    s.stripe.prices.set('price_pro', { id: 'price_pro', productId: 'prod_from_price', active: true, currency: 'brl', amountCents: 19_900, interval: 'month', intervalCount: 1 });
    const result = await s.price.execute(pro.id, { monthlyPriceCents: 21_000 });
    assert.equal(result.plan.stripeProductId, 'prod_from_price');

    const other = setup();
    other.repository.plans.find((plan) => plan.key === 'pro')!.stripeProductId = null;
    const created = await other.price.execute(other.repository.plans.find((plan) => plan.key === 'pro')!.id, { monthlyPriceCents: 21_000 });
    assert.equal(created.plan.stripeProductId, other.stripe.products[0]);
  });

  it('changes nothing when Stripe fails, refuses the default and archived plans, the same amount and a missing Stripe', async () => {
    const s = setup();
    const pro = (await s.catalog.getByKey('pro'))!;
    s.stripe.failCreatePrice = true;
    await assert.rejects(s.price.execute(pro.id, { monthlyPriceCents: 30_000 }), /Stripe rejected/);
    assert.deepEqual((await s.get.execute(pro.id)).prices.map((price) => price.status), ['current']);
    assert.equal(s.audit.length, 0);

    s.stripe.failCreatePrice = false;
    await assert.rejects(s.price.execute(pro.id, { monthlyPriceCents: 19_900 }), /already the current price/);
    await assert.rejects(s.price.execute((await s.catalog.getDefault()).id, { monthlyPriceCents: 1_000 }), /default plan has no price/);
    await s.archive.execute(pro.id);
    await assert.rejects(s.price.execute(pro.id, { monthlyPriceCents: 30_000 }), /unarchive it first/);
    await assert.rejects(setup({ stripe: false }).price.execute(pro.id, { monthlyPriceCents: 30_000 }), BillingNotConfiguredError);
  });

  it('refuses when the plan changed while the Stripe price was being created, logging the orphan ids', async () => {
    const s = setup();
    const pro = (await s.catalog.getByKey('pro'))!;
    const original = s.stripe.gateway.createPrice;
    s.stripe.gateway.createPrice = async (input) => {
      const created = await original(input);
      await s.repository.addPrice(pro.id, priceFixture('price_raced', 10_000)); // another admin got there first
      return created;
    };
    await assert.rejects(s.price.execute(pro.id, { monthlyPriceCents: 30_000 }), ConflictError);
    assert.match(s.logs[0]!, /NOT saved after Stripe succeeded/);
  });
});

describe('archiving plans', () => {
  it('archives and unarchives, auditing both, and refuses the default plan and repeated moves', async () => {
    const s = setup();
    const pro = (await s.catalog.getByKey('pro'))!;

    assert.equal((await s.archive.execute(pro.id)).status, 'archived');
    assert.equal((await s.catalog.listActive()).some((plan) => plan.key === 'pro'), false);
    assert.equal(s.audit[0]!.action, 'admin.billing.plan.archived');
    assert.deepEqual(s.audit[0]!.changes, { status: { before: 'active', after: 'archived' } });
    await assert.rejects(s.archive.execute(pro.id), ConflictError);

    assert.equal((await s.unarchive.execute(pro.id)).status, 'active');
    assert.equal(s.audit[1]!.action, 'admin.billing.plan.unarchived');
    await assert.rejects(s.unarchive.execute(pro.id), ConflictError);

    await assert.rejects(s.archive.execute((await s.catalog.getDefault()).id), /default plan cannot be archived/);
    await assert.rejects(s.archive.execute('00000000-0000-4000-8000-0000000000ff'), NotFoundError);
  });
});

describe('listing plans', () => {
  it('counts subscribers per plan and per price; the default plan has no count', async () => {
    const s = setup();
    s.repository.counts = [{ planKey: 'pro', stripePriceId: 'price_pro', count: 4 }];
    const { items, total } = await s.list.execute();
    assert.equal(total, 2);
    assert.deepEqual(items.map((plan) => [plan.key, plan.subscribers]), [['default', null], ['pro', 4]]);
    assert.equal(items[1]!.prices[0]!.subscribers, 4);
  });
});

describe('the cached plan catalog', () => {
  it('serves from memory for the TTL, then reloads; invalidate() reloads at once', async () => {
    let now = 1_000;
    const { repository, catalog } = testCatalog(undefined, 30_000, () => now);
    await catalog.list();
    await catalog.getByKey('pro');
    await catalog.getDefault();
    assert.equal(repository.loads, 1);

    now += 29_999;
    await catalog.list();
    assert.equal(repository.loads, 1);
    now += 2;
    await catalog.list();
    assert.equal(repository.loads, 2);

    repository.plans.find((plan) => plan.key === 'pro')!.feeBps = 999;
    assert.equal((await catalog.getByKey('pro'))!.feeBps, 100, 'stale until invalidated or expired');
    catalog.invalidate();
    assert.equal((await catalog.getByKey('pro'))!.feeBps, 999);
  });

  it('shares one load between concurrent readers and never caches a load that an invalidation overtook', async () => {
    let release!: () => void;
    let loads = 0;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const catalog = new CachedPlanCatalog(async () => {
      loads += 1;
      const snapshot = [planFixture('default', { isDefault: true, feeBps: loads })];
      if (loads === 1) await gate;
      return snapshot;
    });

    const readers = Promise.all([catalog.list(), catalog.list()]);
    await Promise.resolve();
    assert.equal(loads, 1, 'concurrent readers share a load');
    catalog.invalidate(); // a write committed while the first load was running
    release();
    await readers;

    assert.equal((await catalog.getDefault()).feeBps, 2, 'the overtaken snapshot was not cached');
    assert.equal(loads, 2);
  });

  it('lists the active plans, resolves any price and refuses to run without a default plan', async () => {
    const { repository, catalog } = testCatalog([planFixture('a', { prices: [priceFixture('price_a', 100)] }), planFixture('b', { status: 'archived' })]);
    assert.deepEqual((await catalog.listActive()).map((plan) => plan.key), ['a']);
    assert.equal((await catalog.resolveByStripePriceId('price_a'))!.key, 'a');
    assert.equal(await catalog.resolveByStripePriceId('price_zzz'), null);
    assert.equal(await catalog.getByKey('zzz'), null);
    await assert.rejects(catalog.getDefault(), /no default plan/);
    assert.equal(repository.loads, 1);
  });
});
