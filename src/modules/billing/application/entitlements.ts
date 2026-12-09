import type { EntitlementChecker } from '../../../shared/application/entitlements.port';
import type { TenantTransactionRunner } from '../../../shared/application/tenant-transaction-runner.port';
import { PlanLimitError } from '../../../shared/domain/errors';
import { effectivePlan } from '../domain/subscription';
import type { PlanCatalog, SubscriptionRepository, UsageRepository } from './ports';

/** Used when billing is not enabled: no plan limits apply. */
export class AllowAllEntitlements implements EntitlementChecker {
  async assertCanAddStore(): Promise<void> {}
  async assertCanAddMember(): Promise<void> {}
}

/**
 * Enforces the limits of the tenant's current plan. Reached from inside the use case's transaction (the scope is
 * reused), so the advisory lock serializes concurrent additions of one tenant until the new row is committed.
 * Lowering the plan never removes anything: it only blocks further additions.
 */
export class PlanEntitlements implements EntitlementChecker {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly subscriptions: SubscriptionRepository,
    private readonly usage: UsageRepository,
    private readonly catalog: PlanCatalog,
    private readonly now: () => Date = () => new Date(),
  ) {}

  assertCanAddStore(tenantId: string): Promise<void> {
    return this.runner.run(tenantId, async () => {
      await this.usage.lockTenant();
      const plan = effectivePlan(await this.subscriptions.find(), await this.catalog.list());
      const limit = plan.limits.stores;
      if (limit !== null && (await this.usage.countStores()) >= limit) {
        throw new PlanLimitError(`the ${plan.name} plan allows ${limit} store${limit === 1 ? '' : 's'}: upgrade to add more`);
      }
    });
  }

  assertCanAddMember(tenantId: string): Promise<void> {
    return this.runner.run(tenantId, async () => {
      await this.usage.lockTenant();
      const plan = effectivePlan(await this.subscriptions.find(), await this.catalog.list());
      const limit = plan.limits.members;
      if (limit === null) return;
      // Pending invitations hold a seat, otherwise a plan could be exceeded by inviting before anyone accepts
      const used = (await this.usage.countMembers()) + (await this.usage.countPendingInvitations(this.now()));
      if (used >= limit) {
        throw new PlanLimitError(`the ${plan.name} plan allows ${limit} team member${limit === 1 ? '' : 's'}: upgrade to add more`);
      }
    });
  }
}
