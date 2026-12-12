import { defaultPlan, type Plan } from './plans';
import { effectivePlan, isEntitled, type Subscription } from './subscription';

/** A plan the platform admin gave a tenant without Stripe (courtesy, partnership, test companies). Never deleted. */
export interface PlanGrant {
  id: string;
  tenantId: string;
  planKey: string;
  reason: string;
  /** Clerk user id of the platform admin. */
  grantedBy: string;
  startsAt: Date;
  /** null = until revoked. */
  expiresAt: Date | null;
  /** Also set when a newer grant replaced this one. */
  revokedAt: Date | null;
  revokedBy: string | null;
  createdAt: Date;
}

export type PlanGrantStatus = 'scheduled' | 'active' | 'expired' | 'revoked';

/** An expiry that came before the revocation reads as `expired`: the grant had already ended on its own. */
export function planGrantStatus(grant: Pick<PlanGrant, 'startsAt' | 'expiresAt' | 'revokedAt'>, now: Date): PlanGrantStatus {
  const end = grant.revokedAt && grant.revokedAt.getTime() < now.getTime() ? grant.revokedAt : now;
  if (grant.expiresAt && grant.expiresAt.getTime() <= end.getTime()) return 'expired';
  if (grant.revokedAt) return 'revoked';
  return grant.startsAt.getTime() > now.getTime() ? 'scheduled' : 'active';
}

export const isGrantActive = (grant: Pick<PlanGrant, 'startsAt' | 'expiresAt' | 'revokedAt'> | null, now: Date): boolean =>
  grant !== null && planGrantStatus(grant, now) === 'active';

/** Where the plan a tenant gets right now comes from. */
export type PlanSource = 'grant' | 'subscription' | 'default';

export interface ResolvedPlan {
  plan: Plan;
  source: PlanSource;
  /** The active grant, when it decided the plan. */
  grant: PlanGrant | null;
}

/**
 * The plan a tenant gets right now. Precedence: an ACTIVE grant wins over everything (even a higher paid subscription: the
 * admin decided), then an entitled subscription, then the default plan. A grant's plan may have been archived since: it
 * keeps serving, like a subscriber's. A grant never changes the Stripe subscription or the fee added to its invoices.
 */
export function resolvePlan(
  subscription: Pick<Subscription, 'status' | 'planKey'> | null,
  grant: PlanGrant | null,
  plans: readonly Plan[],
  now: Date,
): ResolvedPlan {
  if (grant && isGrantActive(grant, now)) {
    const plan = plans.find((candidate) => candidate.key === grant.planKey);
    if (plan && !plan.isDefault) return { plan, source: 'grant', grant };
  }
  const plan = effectivePlan(subscription, plans);
  const fromSubscription = subscription !== null && isEntitled(subscription) && !plan.isDefault;
  return { plan: fromSubscription ? plan : defaultPlan(plans), source: fromSubscription ? 'subscription' : 'default', grant: null };
}
