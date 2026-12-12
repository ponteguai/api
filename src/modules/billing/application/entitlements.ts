import type { EntitlementChecker } from '../../../shared/application/entitlements.port';
import type { TenantTransactionRunner } from '../../../shared/application/tenant-transaction-runner.port';
import { PlanLimitError } from '../../../shared/domain/errors';
import { resolvePlan } from '../domain/plan-grant';
import { usageMonthStart } from '../domain/plans';
import type { PlanCatalog, PlanGrantRepository, SubscriptionRepository, UsageRepository } from './ports';

/** Used when billing is not enabled: no plan limits apply. */
export class AllowAllEntitlements implements EntitlementChecker {
  async assertCanAddStore(): Promise<void> {}
  async assertCanAddMember(): Promise<void> {}
  async assertCanAddChannel(): Promise<void> {}
  async assertCanAddAgent(): Promise<void> {}
  aiRepliesAvailable(): Promise<boolean> {
    return Promise.resolve(true);
  }
  async assertCanRunDesign(): Promise<void> {}
  async recordDesignRun(): Promise<void> {}
}

const plural = (count: number, singular: string, pluralForm = `${singular}s`) => `${count} ${count === 1 ? singular : pluralForm}`;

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
    private readonly grants: PlanGrantRepository,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** An active plan grant wins over the subscription and the default plan (see resolvePlan). */
  private async plan(tenantId: string) {
    return resolvePlan(await this.subscriptions.find(), await this.grants.findOpen(tenantId), await this.catalog.list(), this.now()).plan;
  }

  assertCanAddStore(tenantId: string): Promise<void> {
    return this.runner.run(tenantId, async () => {
      await this.usage.lockTenant();
      const plan = await this.plan(tenantId);
      const limit = plan.limits.stores;
      if (limit !== null && (await this.usage.countStores()) >= limit) {
        throw new PlanLimitError(`the ${plan.name} plan allows ${plural(limit, 'store')}: upgrade to add more`);
      }
    });
  }

  assertCanAddMember(tenantId: string): Promise<void> {
    return this.runner.run(tenantId, async () => {
      await this.usage.lockTenant();
      const plan = await this.plan(tenantId);
      const limit = plan.limits.members;
      if (limit === null) return;
      // Pending invitations hold a seat, otherwise a plan could be exceeded by inviting before anyone accepts
      const used = (await this.usage.countMembers()) + (await this.usage.countPendingInvitations(this.now()));
      if (used >= limit) {
        throw new PlanLimitError(`the ${plan.name} plan allows ${plural(limit, 'team member')}: upgrade to add more`);
      }
    });
  }

  assertCanAddChannel(tenantId: string): Promise<void> {
    return this.runner.run(tenantId, async () => {
      await this.usage.lockTenant();
      const plan = await this.plan(tenantId);
      const limit = plan.limits.channels;
      if (limit !== null && (await this.usage.countChannels()) >= limit) {
        throw new PlanLimitError(`the ${plan.name} plan allows ${plural(limit, 'WhatsApp number')}: upgrade to connect more`);
      }
    });
  }

  assertCanAddAgent(tenantId: string): Promise<void> {
    return this.runner.run(tenantId, async () => {
      await this.usage.lockTenant();
      const plan = await this.plan(tenantId);
      const limit = plan.limits.agents;
      if (limit !== null && (await this.usage.countAgents()) >= limit) {
        throw new PlanLimitError(`the ${plan.name} plan allows ${plural(limit, 'AI agent')}: upgrade to add more`);
      }
    });
  }

  aiRepliesAvailable(tenantId: string): Promise<boolean> {
    return this.runner.run(tenantId, async () => {
      const limit = (await this.plan(tenantId)).limits.aiRepliesPerMonth;
      if (limit === null) return true;
      return (await this.usage.countAgentReplies(usageMonthStart(this.now()))) < limit;
    });
  }

  assertCanRunDesign(tenantId: string): Promise<void> {
    return this.runner.run(tenantId, async () => {
      const plan = await this.plan(tenantId);
      const limit = plan.limits.designRunsPerMonth;
      if (limit !== null && (await this.usage.countDesignRuns(usageMonthStart(this.now()))) >= limit) {
        throw new PlanLimitError(`the ${plan.name} plan allows ${plural(limit, 'AI design run')} per month: upgrade or wait for next month`);
      }
    });
  }

  recordDesignRun(tenantId: string, storeId: string): Promise<void> {
    return this.runner.run(tenantId, () => this.usage.recordDesignRun(tenantId, storeId, this.now()));
  }
}
