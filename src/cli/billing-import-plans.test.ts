import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ImportPlansError, importBillingPlans, parseImportArguments, parseLegacyPlans } from './billing-import-plans';
import type { AuditEntry } from '../modules/audit/domain/audit';
import { FakeBillingGateway } from '../modules/billing/infrastructure/testing/fake-billing-gateway';
import { InMemoryPlanRepository, planFixture } from '../modules/billing/infrastructure/testing/in-memory-plans';

const runner = {
  run: <T>(_tenantId: string, work: () => Promise<T>) => work(),
  runAsUser: <T>(_userId: string, work: () => Promise<T>) => work(),
  runAsSystem: <T>(work: () => Promise<T>) => work(),
};
const free = { key: 'free', name: 'Free', monthlyPriceCents: 0, stripePriceId: null, feeBps: 300, limits: { stores: 1, members: 2 } };
const pro = { key: 'pro', name: 'Pro', monthlyPriceCents: 19_900, stripePriceId: 'price_pro', feeBps: 100, limits: { stores: 5, members: null } };

describe('billing:import-plans', () => {
  it('parses its arguments', () => {
    assert.deepEqual(parseImportArguments(['--', '--file', 'plans.json']), { file: 'plans.json', dryRun: false, trialDays: 0 });
    assert.deepEqual(parseImportArguments(['--file=plans.json', '--dry-run', '--trial-days=14']), { file: 'plans.json', dryRun: true, trialDays: 14 });
    assert.throws(() => parseImportArguments([]), /--file/);
    assert.throws(() => parseImportArguments(['--file', 'p.json', '--trial-days=91']), /trial-days/);
    assert.throws(() => parseImportArguments(['--file', 'p.json', '--nope']), /Unknown argument/);
  });

  it('accepts the old BILLING_PLANS shape and refuses what the old validation refused', () => {
    assert.equal(parseLegacyPlans(JSON.stringify([free, pro])).length, 2);
    assert.throws(() => parseLegacyPlans('not json'), ImportPlansError);
    assert.throws(() => parseLegacyPlans(JSON.stringify([pro])), /exactly one plan must be the default/);
    assert.throws(() => parseLegacyPlans(JSON.stringify([free, pro, { ...pro, stripePriceId: 'price_other' }])), /unique/);
    assert.throws(() => parseLegacyPlans(JSON.stringify([free, pro, { ...pro, key: 'pro2' }])), /only one plan/);
    assert.throws(() => parseLegacyPlans(JSON.stringify([free, { ...pro, key: 'default' }])), /reserved/);
    assert.throws(() => parseLegacyPlans(JSON.stringify([free, { ...pro, limits: { stores: 1, seats: 2 } }])), /invalid/);
  });

  it('imports once, never overwrites, and leaves an edited default plan alone', async () => {
    const repository = new InMemoryPlanRepository([planFixture('default', { isDefault: true, name: 'Padrão' })]);
    const audit: AuditEntry[] = [];
    const logger = { record: async (entry: AuditEntry) => void audit.push(entry), recordDetached: async () => undefined };
    const stripe = new FakeBillingGateway();
    stripe.prices.set('price_pro', { id: 'price_pro', productId: 'prod_pro', active: true, currency: 'brl', amountCents: 19_900, interval: 'month', intervalCount: 1 });
    const run = (dryRun: boolean, gateway: FakeBillingGateway | null = stripe) => importBillingPlans(runner, repository, gateway?.gateway ?? null, logger, parseLegacyPlans(JSON.stringify([free, pro])), { dryRun, trialDays: 7 });

    const dry = await run(true);
    assert.deepEqual([dry.created, dry.updated.length, repository.plans.length], [['pro'], 1, 1]);

    const first = await run(false);
    assert.deepEqual([first.created, first.updated, first.stripeValidated], [['pro'], ['default (from "free")'], true]);
    assert.deepEqual(repository.plans.map((plan) => [plan.key, plan.feeBps, plan.trialDays, plan.stripeProductId]), [['default', 300, 0, null], ['pro', 100, 7, 'prod_pro']]);
    assert.deepEqual(audit.map((entry) => entry.action), ['admin.billing.plan.updated', 'admin.billing.plan.created']);

    const second = await run(false);
    assert.deepEqual([second.created, second.updated, repository.plans.length, audit.length], [[], [], 2, 2]);

    await repository.update(repository.plans[1]!.id, { feeBps: 999 });
    await run(false);
    assert.equal(repository.plans[1]!.feeBps, 999);
  });

  it('trusts the file when Stripe is not configured, but refuses a price Stripe cannot sell', async () => {
    const repository = new InMemoryPlanRepository([planFixture('default', { isDefault: true })]);
    const logger = { record: async () => undefined, recordDetached: async () => undefined };
    const report = await importBillingPlans(runner, repository, null, logger, parseLegacyPlans(JSON.stringify([free, pro])), { dryRun: false, trialDays: 0 });
    assert.deepEqual([report.stripeValidated, report.created, repository.plans[1]!.prices[0]!.amountCents], [false, ['pro'], 19_900]);

    const stripe = new FakeBillingGateway();
    stripe.prices.set('price_pro', { id: 'price_pro', productId: 'p', active: false, currency: 'brl', amountCents: 19_900, interval: 'month', intervalCount: 1 });
    await assert.rejects(
      importBillingPlans(runner, new InMemoryPlanRepository([planFixture('default', { isDefault: true })]), stripe.gateway, logger, parseLegacyPlans(JSON.stringify([free, pro])), { dryRun: false, trialDays: 0 }),
      /inactive/,
    );
  });
});
