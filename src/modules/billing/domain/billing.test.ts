import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ValidationError } from '../../../shared/domain/errors';
import { priceFixture, planFixture } from '../infrastructure/testing/in-memory-plans';
import { feeCents, feeDescription, feeWindow, percent } from './fees';
import {
  NO_LIMITS,
  changePriceSchema,
  createPlanSchema,
  currentPrice,
  defaultPlan,
  isPurchasable,
  legacyPlansSchema,
  paidPlanByKey,
  planByPriceId,
  priceOf,
  updatePlanSchema,
  usageMonthEnd,
  usageMonthStart,
  type Plan,
} from './plans';
import { effectivePlan, isEntitled } from './subscription';
import { isGrantActive, planGrantStatus, resolvePlan, type PlanGrant } from './plan-grant';

const plans: Plan[] = [
  planFixture('free', { isDefault: true, name: 'Grátis', limits: { stores: 1, members: 2 } }),
  planFixture('pro', {
    name: 'Pro',
    feeBps: 150,
    limits: { stores: 5, members: 10 },
    prices: [priceFixture('price_pro123', 19_900), priceFixture('price_pro_old', 14_900, { status: 'retired' })],
  }),
  planFixture('business', { name: 'Business', feeBps: 80, prices: [priceFixture('price_biz456', 49_900)] }),
];

describe('feeCents', () => {
  it('takes the percentage of revenue, rounding down to the cent', () => {
    assert.equal(feeCents(1_000_000, 150), 15_000); // 1.5% of R$ 10.000,00
    assert.equal(feeCents(12_345, 150), 185); // 185,175 -> 185
    assert.equal(feeCents(99, 100), 0);
    assert.equal(feeCents(0, 5_000), 0);
    assert.equal(feeCents(500, 10_000), 500);
    assert.equal(feeCents(1_000_000, 0), 0);
  });

  it('is exact for amounts that overflow floating point', () => {
    assert.equal(feeCents(Number.MAX_SAFE_INTEGER, 1), Number((BigInt(Number.MAX_SAFE_INTEGER) * 1n) / 10_000n));
    assert.equal(feeCents(9_007_199_254_740_991, 10_000), 9_007_199_254_740_991);
  });

  it('rejects invalid input', () => {
    for (const [revenue, bps] of [[-1, 100], [1.5, 100], [Number.NaN, 100], [100, -1], [100, 10_001], [100, 1.5]]) {
      assert.throws(() => feeCents(revenue!, bps!), ValidationError, `${revenue}/${bps}`);
    }
  });
});

describe('feeWindow', () => {
  const start = new Date('2026-05-15T12:00:00Z');
  const renewal = new Date('2026-06-15T12:00:00Z');

  it('starts at the subscription start for the first renewal', () => {
    assert.deepEqual(feeWindow(null, start, renewal), { start, end: renewal });
  });

  it('continues from the last settled window, so a missed one is carried over', () => {
    const lastEnd = new Date('2026-06-15T12:00:00Z');
    const next = new Date('2026-08-15T12:00:00Z'); // July's invoice was never updated
    assert.deepEqual(feeWindow(lastEnd, start, next), { start: lastEnd, end: next });
  });

  it('has nothing to settle for empty or inverted windows, or without a start', () => {
    assert.equal(feeWindow(renewal, start, renewal), null);
    assert.equal(feeWindow(renewal, start, start), null);
    assert.equal(feeWindow(null, null, renewal), null);
  });

  it('does not bill the gap between a cancellation and a later new subscription', () => {
    const lastEnd = new Date('2026-06-15T12:00:00Z'); // settled when the first subscription ended
    const newStart = new Date('2026-09-01T12:00:00Z'); // the tenant came back months later
    assert.deepEqual(feeWindow(lastEnd, newStart, new Date('2026-10-01T12:00:00Z')), { start: newStart, end: new Date('2026-10-01T12:00:00Z') });
  });
});

describe('invoice line text', () => {
  it('names the rate, the base and the period in Portuguese', () => {
    const text = feeDescription({ start: new Date('2026-05-15T12:00:00Z'), end: new Date('2026-06-15T12:00:00Z') }, 1_000_000, 150);
    assert.match(text, /Taxa sobre faturamento \(1,5%\)/);
    assert.match(text, /10\.000,00/);
    assert.match(text, /15\/05\/2026 a 15\/06\/2026/);
    assert.equal(percent(100), '1%');
    assert.equal(percent(25), '0,25%');
  });
});

describe('monthly usage window', () => {
  it('is the calendar month in Brazil (UTC-3), which starts at 03:00 UTC', () => {
    const window = (iso: string) => [usageMonthStart(new Date(iso)).toISOString(), usageMonthEnd(new Date(iso)).toISOString()];
    assert.deepEqual(window('2026-07-20T12:00:00Z'), ['2026-07-01T03:00:00.000Z', '2026-08-01T03:00:00.000Z']);
    // 00:59 UTC on August 1st is still July 31st at 21:59 in Brazil
    assert.deepEqual(window('2026-08-01T00:59:00Z'), ['2026-07-01T03:00:00.000Z', '2026-08-01T03:00:00.000Z']);
    assert.deepEqual(window('2026-08-01T03:00:00Z'), ['2026-08-01T03:00:00.000Z', '2026-09-01T03:00:00.000Z']);
    // The year rolls over
    assert.deepEqual(window('2026-12-31T23:00:00Z'), ['2026-12-01T03:00:00.000Z', '2027-01-01T03:00:00.000Z']);
  });
});

describe('plan schemas', () => {
  const valid = {
    key: 'pro',
    name: 'Pro',
    feeBps: 150,
    limits: { stores: 5, members: null, channels: 3, agents: 3, aiRepliesPerMonth: 2_000, designRunsPerMonth: 100 },
    monthlyPriceCents: 19_900,
  };

  it('accepts a plan with a new price or with an existing Stripe price, never both or neither', () => {
    assert.equal(createPlanSchema.safeParse(valid).success, true);
    const { monthlyPriceCents: _price, ...withoutPrice } = valid;
    assert.equal(createPlanSchema.safeParse({ ...withoutPrice, stripePriceId: 'price_abc123' }).success, true);
    assert.equal(createPlanSchema.safeParse(withoutPrice).success, false, 'non-default plans always have a price');
    assert.equal(createPlanSchema.safeParse({ ...valid, stripePriceId: 'price_abc123' }).success, false);
  });

  it('rejects malformed plans', () => {
    const bad: [string, Record<string, unknown>][] = [
      ['bad key', { ...valid, key: 'Pro Plan' }],
      ['one-character key', { ...valid, key: 'p' }],
      ['32-character key', { ...valid, key: 'a'.repeat(32) }],
      ['fee above 100%', { ...valid, feeBps: 10_001 }],
      ['negative limit', { ...valid, limits: { ...valid.limits, stores: -1 } }],
      ['negative AI reply limit', { ...valid, limits: { ...valid.limits, aiRepliesPerMonth: -1 } }],
      ['unknown limit key', { ...valid, limits: { ...valid.limits, domains: 3 } }],
      ['missing limit key', { ...valid, limits: { stores: 1 } }],
      ['missing AI limit (an omission must never mean unlimited)', { ...valid, limits: { stores: 1, members: 1, channels: null, agents: null } }],
      ['trial above 90 days', { ...valid, trialDays: 91 }],
      ['price below R$ 1,00', { ...valid, monthlyPriceCents: 99 }],
      ['fractional price', { ...valid, monthlyPriceCents: 19_900.5 }],
      ['bad Stripe price id', { key: 'pro', name: 'Pro', feeBps: 0, limits: NO_LIMITS, stripePriceId: 'prod_123' }],
      ['unknown field', { ...valid, isDefault: true }],
    ];
    for (const [label, input] of bad) assert.equal(createPlanSchema.safeParse(input).success, false, label);
  });

  it('keeps updates partial, non-empty and without the key', () => {
    assert.equal(updatePlanSchema.safeParse({ feeBps: 0 }).success, true);
    assert.equal(updatePlanSchema.safeParse({ description: null }).success, true);
    assert.equal(updatePlanSchema.safeParse({}).success, false);
    assert.equal(updatePlanSchema.safeParse({ key: 'other' }).success, false);
    assert.equal(updatePlanSchema.safeParse({ limits: { stores: 1 } }).success, false);
  });

  it('accepts the retired BILLING_PLANS shape for the import', () => {
    assert.equal(changePriceSchema.safeParse({ monthlyPriceCents: 100 }).success, true);
    assert.equal(changePriceSchema.safeParse({ monthlyPriceCents: 99 }).success, false);
    assert.equal(changePriceSchema.safeParse({ monthlyPriceCents: 500, stripePriceId: 'price_x' }).success, false);
    const legacy = [
      { key: 'free', name: 'Grátis', monthlyPriceCents: 0, stripePriceId: null, feeBps: 0, limits: { stores: 1, members: 2 } },
      { key: 'pro', name: 'Pro', monthlyPriceCents: 19_900, stripePriceId: 'price_pro123', feeBps: 150, limits: { stores: 5, members: 10 } },
    ];
    assert.equal(legacyPlansSchema.safeParse(legacy).success, true);
    // The old variable only knew stores and members: the new limits start unlimited
    assert.deepEqual(legacyPlansSchema.parse(legacy)[1]!.limits, { ...NO_LIMITS, stores: 5, members: 10 });
    assert.equal(legacyPlansSchema.safeParse([]).success, false);
    assert.equal(legacyPlansSchema.safeParse([{ ...legacy[1], limits: { stores: 1 } }]).success, false);
  });
});

describe('plan helpers', () => {
  it('finds the default plan, paid plans by key and any plan by any of its prices', () => {
    assert.equal(defaultPlan(plans).key, 'free');
    assert.equal(paidPlanByKey(plans, 'pro')?.key, 'pro');
    assert.equal(paidPlanByKey(plans, 'free'), undefined, 'the default plan cannot be purchased');
    assert.equal(planByPriceId(plans, 'price_biz456')?.key, 'business');
    assert.equal(planByPriceId(plans, 'price_pro_old')?.key, 'pro', 'a retired price still resolves');
    assert.equal(planByPriceId(plans, 'price_unknown'), undefined);
    assert.equal(currentPrice(plans[1]!)?.stripePriceId, 'price_pro123');
    assert.equal(priceOf(plans[1]!, 'price_pro_old')?.amountCents, 14_900);
  });

  it('sells only active, non-default plans with a current price', () => {
    assert.equal(isPurchasable(plans[0]!), false);
    assert.equal(isPurchasable(plans[1]!), true);
    assert.equal(isPurchasable({ ...plans[1]!, status: 'archived' }), false);
    assert.equal(isPurchasable({ ...plans[1]!, prices: [] }), false);
    assert.equal(isPurchasable({ ...plans[1]!, prices: [priceFixture('price_x', 100, { status: 'retired' })] }), false);
  });
});

describe('effectivePlan', () => {
  it('uses the purchased plan while the subscription is entitled', () => {
    for (const status of ['active', 'trialing', 'past_due'] as const) {
      assert.equal(effectivePlan({ status, planKey: 'pro' }, plans).key, 'pro', status);
      assert.equal(isEntitled({ status }), true);
    }
  });

  it('keeps an archived plan for the tenants already on it', () => {
    const archived = plans.map((plan) => (plan.key === 'pro' ? { ...plan, status: 'archived' as const } : plan));
    assert.equal(effectivePlan({ status: 'active', planKey: 'pro' }, archived).key, 'pro');
  });

  it('falls back to the default plan when there is no paid, entitled subscription', () => {
    for (const status of ['none', 'incomplete', 'incomplete_expired', 'canceled', 'unpaid', 'paused'] as const) {
      assert.equal(effectivePlan({ status, planKey: 'pro' }, plans).key, 'free', status);
      assert.equal(isEntitled({ status }), false);
    }
    assert.equal(effectivePlan(null, plans).key, 'free');
    assert.equal(effectivePlan({ status: 'active', planKey: null }, plans).key, 'free');
    assert.equal(effectivePlan({ status: 'active', planKey: 'retired-plan' }, plans).key, 'free');
    assert.equal(effectivePlan({ status: 'active', planKey: 'free' }, plans).key, 'free');
    assert.equal(isEntitled(null), false);
  });
});

describe('plan grants', () => {
  const now = new Date('2026-07-20T12:00:00Z');
  const grant = (overrides: Partial<PlanGrant> = {}): PlanGrant => ({
    id: 'g1',
    tenantId: 't1',
    planKey: 'business',
    reason: 'Parceria',
    grantedBy: 'user_admin',
    startsAt: new Date('2026-07-01T00:00:00Z'),
    expiresAt: null,
    revokedAt: null,
    revokedBy: null,
    createdAt: new Date('2026-07-01T00:00:00Z'),
    ...overrides,
  });

  it('derives the status from the start, the expiry and the revocation', () => {
    assert.equal(planGrantStatus(grant(), now), 'active');
    assert.equal(planGrantStatus(grant({ startsAt: new Date('2026-08-01T00:00:00Z') }), now), 'scheduled');
    assert.equal(planGrantStatus(grant({ expiresAt: now }), now), 'expired', 'the expiry instant is already out');
    assert.equal(planGrantStatus(grant({ revokedAt: new Date('2026-07-10T00:00:00Z'), revokedBy: 'a' }), now), 'revoked');
    // Closed by a newer grant after it had already expired: it reads as expired, not revoked
    assert.equal(planGrantStatus(grant({ expiresAt: new Date('2026-07-05T00:00:00Z'), revokedAt: new Date('2026-07-10T00:00:00Z'), revokedBy: 'a' }), now), 'expired');
    assert.equal(planGrantStatus(grant({ expiresAt: new Date('2026-07-15T00:00:00Z'), revokedAt: new Date('2026-07-10T00:00:00Z'), revokedBy: 'a' }), now), 'revoked');
    assert.equal(isGrantActive(null, now), false);
  });

  it('puts an active grant ahead of the subscription and the default plan', () => {
    const resolved = resolvePlan({ status: 'active', planKey: 'pro' }, grant(), plans, now);
    assert.deepEqual([resolved.plan.key, resolved.source, resolved.grant?.id], ['business', 'grant', 'g1']);
    const archived = plans.map((plan) => (plan.key === 'business' ? { ...plan, status: 'archived' as const } : plan));
    assert.equal(resolvePlan(null, grant(), archived, now).plan.key, 'business', 'an archived plan keeps serving its grant');
  });

  it('falls back to the subscription, then the default plan, when the grant is not active or its plan is unknown', () => {
    const expired = grant({ expiresAt: new Date('2026-07-10T00:00:00Z') });
    const pick = (r: ReturnType<typeof resolvePlan>) => [r.plan.key, r.source, r.grant];
    assert.deepEqual(pick(resolvePlan({ status: 'active', planKey: 'pro' }, expired, plans, now)), ['pro', 'subscription', null]);
    assert.deepEqual(pick(resolvePlan({ status: 'canceled', planKey: 'pro' }, expired, plans, now)), ['free', 'default', null]);
    assert.deepEqual(pick(resolvePlan(null, grant({ planKey: 'gone' }), plans, now)), ['free', 'default', null]);
    assert.deepEqual(pick(resolvePlan(null, grant({ planKey: 'free' }), plans, now)), ['free', 'default', null]);
    assert.deepEqual(pick(resolvePlan({ status: 'active', planKey: 'unknown' }, null, plans, now)), ['free', 'default', null]);
  });
});
