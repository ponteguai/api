export interface EntitlementChecker {
  /** Throws PlanLimitError when the tenant's plan does not allow one more store. */
  assertCanAddStore(tenantId: string): Promise<void>;
  /** Counts members and pending invitations; throws PlanLimitError when one more would exceed the plan. */
  assertCanAddMember(tenantId: string): Promise<void>;
  /** Throws PlanLimitError when the plan does not allow one more WhatsApp number (channel). */
  assertCanAddChannel(tenantId: string): Promise<void>;
  /** Throws PlanLimitError when the plan does not allow one more AI agent. */
  assertCanAddAgent(tenantId: string): Promise<void>;
  /**
   * Whether the plan still has AI replies left this month. Never throws: at the limit the agent hands the conversation
   * to a person instead of answering.
   */
  aiRepliesAvailable(tenantId: string): Promise<boolean>;
  /** Throws PlanLimitError when this month's AI design runs are used up. */
  assertCanRunDesign(tenantId: string): Promise<void>;
  /** Counts one successful AI design run towards the month. */
  recordDesignRun(tenantId: string, storeId: string): Promise<void>;
}

export const ENTITLEMENT_CHECKER = Symbol('EntitlementChecker');
