export interface EntitlementChecker {
  /** Throws PlanLimitError when the tenant's plan does not allow one more store. */
  assertCanAddStore(tenantId: string): Promise<void>;
  /** Counts members and pending invitations; throws PlanLimitError when one more would exceed the plan. */
  assertCanAddMember(tenantId: string): Promise<void>;
}

export const ENTITLEMENT_CHECKER = Symbol('EntitlementChecker');
