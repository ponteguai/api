import { defaultPlan, paidPlanByKey, type Plan } from './plans';

export type SubscriptionStatus =
  | 'none'
  | 'incomplete'
  | 'incomplete_expired'
  | 'trialing'
  | 'active'
  | 'past_due'
  | 'canceled'
  | 'unpaid'
  | 'paused';

export const SUBSCRIPTION_STATUSES: readonly SubscriptionStatus[] = [
  'none', 'incomplete', 'incomplete_expired', 'trialing', 'active', 'past_due', 'canceled', 'unpaid', 'paused',
];

export interface Subscription {
  id: string;
  tenantId: string;
  stripeCustomerId: string;
  stripeSubscriptionId: string | null;
  planKey: string | null;
  /** The Stripe price the tenant subscribed to (null until the next sync for older rows). */
  stripePriceId: string | null;
  status: SubscriptionStatus;
  currency: string | null;
  startedAt: Date | null;
  currentPeriodStart: Date | null;
  currentPeriodEnd: Date | null;
  cancelAtPeriodEnd: boolean;
  finalSettledAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

/** `past_due` keeps the plan while Stripe retries the charge; every other state falls back to the default plan. */
const ENTITLED: readonly SubscriptionStatus[] = ['trialing', 'active', 'past_due'];

export const isEntitled = (subscription: Pick<Subscription, 'status'> | null): boolean =>
  subscription !== null && ENTITLED.includes(subscription.status);

/** The plan a tenant gets right now. Downgrades never delete anything: they only block new additions. Archived plans keep serving their subscribers. */
export function effectivePlan(subscription: Pick<Subscription, 'status' | 'planKey'> | null, plans: readonly Plan[]): Plan {
  if (subscription && isEntitled(subscription) && subscription.planKey) {
    const plan = paidPlanByKey(plans, subscription.planKey);
    if (plan) return plan;
  }
  return defaultPlan(plans);
}
