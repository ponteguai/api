import { z } from 'zod';

export interface PlanLimits {
  /** Every limit: null = unlimited. */
  stores: number | null;
  members: number | null;
  /** WhatsApp numbers (channels). */
  channels: number | null;
  /** AI agents. */
  agents: number | null;
  /** Messages the AI agents send per calendar month. At the limit the agent hands the conversation to a person. */
  aiRepliesPerMonth: number | null;
  /** Successful AI design generations per calendar month. */
  designRunsPerMonth: number | null;
}

export const LIMIT_KEYS = ['stores', 'members', 'channels', 'agents', 'aiRepliesPerMonth', 'designRunsPerMonth'] as const;
export const NO_LIMITS: PlanLimits = { stores: null, members: null, channels: null, agents: null, aiRepliesPerMonth: null, designRunsPerMonth: null };

/**
 * The start of the calendar month `now` falls in, in Brazil (UTC-3, no daylight saving): the window the monthly limits
 * are counted in.
 */
export function usageMonthStart(now: Date): Date {
  const local = new Date(now.getTime() - 3 * 60 * 60_000);
  return new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), 1, 3));
}

/** When the monthly counters start over. */
export function usageMonthEnd(now: Date): Date {
  const start = usageMonthStart(now);
  return new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1, 3));
}

export type PlanStatus = 'active' | 'archived';
export type PlanPriceStatus = 'current' | 'retired';

/** A Stripe price of a plan. Prices are immutable: a change is a new price and the old one is retired (never removed). */
export interface PlanPrice {
  id: string;
  stripePriceId: string;
  amountCents: number;
  status: PlanPriceStatus;
  createdAt: Date;
}

export interface Plan {
  id: string;
  /** Immutable slug, also stored in subscriptions.plan_key. */
  key: string;
  name: string;
  description: string | null;
  /** Fee on the tenant's revenue, in basis points (100 = 1%). Read at invoice creation. */
  feeBps: number;
  limits: PlanLimits;
  /** Trial of a tenant's first subscription to this plan. */
  trialDays: number;
  /** Applies to tenants without a paid subscription. Exactly one; it never has a price and is never archived. */
  isDefault: boolean;
  /** Archived plans cannot be chosen by new subscribers but keep serving the existing ones. */
  status: PlanStatus;
  sortOrder: number;
  stripeProductId: string | null;
  /** Every price the plan ever had (current first). Subscribers on a retired price still resolve to the plan. */
  prices: PlanPrice[];
}

export const currentPrice = (plan: Plan): PlanPrice | null => plan.prices.find((price) => price.status === 'current') ?? null;
/** Subscriptions that predate `subscriptions.stripe_price_id` were made before any price change: they pay the plan's oldest price. */
export const legacyPrice = (plan: Plan): PlanPrice | null => [...plan.prices].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())[0] ?? null;
export const priceOf = (plan: Plan, stripePriceId: string): PlanPrice | undefined => plan.prices.find((price) => price.stripePriceId === stripePriceId);
/** New subscriptions can only start on an active, non-default plan that has a current price. */
export const isPurchasable = (plan: Plan): boolean => !plan.isDefault && plan.status === 'active' && currentPrice(plan) !== null;

export const defaultPlan = (plans: readonly Plan[]): Plan => plans.find((plan) => plan.isDefault)!;
export const paidPlanByKey = (plans: readonly Plan[], key: string): Plan | undefined => plans.find((plan) => plan.key === key && !plan.isDefault);
/** Resolves through ANY price of ANY plan (current or retired): grandfathered subscribers keep their plan. */
export const planByPriceId = (plans: readonly Plan[], priceId: string): Plan | undefined => plans.find((plan) => priceOf(plan, priceId) !== undefined);

const limit = z.number().int().min(0).max(1_000_000).nullable();
/** Unknown keys are rejected on purpose: a typo must not silently become "unlimited". Every limit must be stated (null = unlimited). */
export const limitsSchema = z.strictObject({
  stores: limit,
  members: limit,
  channels: limit,
  agents: limit,
  aiRepliesPerMonth: limit,
  designRunsPerMonth: limit,
});

export const PLAN_KEY_PATTERN = /^[a-z0-9][a-z0-9_-]{1,30}$/;
export const planKeySchema = z.string().regex(PLAN_KEY_PATTERN, 'key must be 2-31 characters: a-z, 0-9, _ and -');
export const stripePriceIdSchema = z.string().regex(/^price_[A-Za-z0-9_]+$/, 'stripePriceId must look like price_...');
const priceAmount = z.number().int().min(100, 'at least R$ 1,00 (100 cents)').max(100_000_000);

export const planFields = {
  name: z.string().trim().min(1).max(60),
  description: z.string().trim().max(300).nullable(),
  feeBps: z.number().int().min(0).max(10_000),
  limits: limitsSchema,
  trialDays: z.number().int().min(0).max(90),
  sortOrder: z.number().int().min(-1000).max(1000),
};

export const createPlanSchema = z
  .strictObject({
    key: planKeySchema,
    name: planFields.name,
    description: planFields.description.optional(),
    feeBps: planFields.feeBps,
    limits: planFields.limits,
    trialDays: planFields.trialDays.optional(),
    sortOrder: planFields.sortOrder.optional(),
    monthlyPriceCents: priceAmount.optional(),
    stripePriceId: stripePriceIdSchema.optional(),
  })
  .refine((input) => (input.monthlyPriceCents === undefined) !== (input.stripePriceId === undefined), {
    message: 'send exactly one of monthlyPriceCents (a new Stripe price) or stripePriceId (adopt an existing one)',
    path: ['monthlyPriceCents'],
  });
export type CreatePlanInput = z.infer<typeof createPlanSchema>;

export const updatePlanSchema = z
  .strictObject({
    name: planFields.name.optional(),
    description: planFields.description.optional(),
    feeBps: planFields.feeBps.optional(),
    limits: planFields.limits.optional(),
    trialDays: planFields.trialDays.optional(),
    sortOrder: planFields.sortOrder.optional(),
  })
  .refine((input) => Object.keys(input).length > 0, { message: 'nothing to change' });
export type UpdatePlanInput = z.infer<typeof updatePlanSchema>;

export const changePriceSchema = z.strictObject({ monthlyPriceCents: priceAmount });

/** The shape of the retired BILLING_PLANS variable, accepted by `billing:import-plans`. It only knew stores and members. */
export const legacyPlansSchema = z
  .array(
    z.object({
      key: planKeySchema,
      name: planFields.name,
      monthlyPriceCents: z.number().int().min(0),
      stripePriceId: stripePriceIdSchema.nullable(),
      feeBps: planFields.feeBps,
      limits: z.strictObject({ stores: limit, members: limit }).transform((legacy): PlanLimits => ({ ...NO_LIMITS, ...legacy })),
    }),
  )
  .min(1);
export type LegacyPlan = z.infer<typeof legacyPlansSchema>[number];

/** Plan used when billing is off: no limits, no fee. */
export const UNLIMITED_PLAN: Plan = {
  id: '00000000-0000-0000-0000-000000000000',
  key: 'default',
  name: 'Padrão',
  description: null,
  feeBps: 0,
  limits: NO_LIMITS,
  trialDays: 0,
  isDefault: true,
  status: 'active',
  sortOrder: 0,
  stripeProductId: null,
  prices: [],
};
