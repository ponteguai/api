import type { TenantTransactionRunner } from '../../../shared/application/tenant-transaction-runner.port';
import type { Page } from '../../../shared/domain/pagination';
import { parsePaging } from '../../audit/application/audit';
import type { PlanCatalog } from '../../billing/application/ports';
import type { Plan } from '../../billing/domain/plans';
import { effectivePlan, type SubscriptionStatus } from '../../billing/domain/subscription';
import { ValidationError } from '../../../shared/domain/errors';
import {
  CHANNEL_STATUSES,
  ESTIMATED_COST_PER_AI_REPLY_CENTS,
  ESTIMATED_COST_PER_DESIGN_RUN_CENTS,
  UNANSWERED_AFTER_MS,
  UNANSWERED_WINDOW_MS,
  channelAttention,
  compareByAttention,
  estimatedAiCostCents,
  parseUsageMonth,
  percentUsed,
  type AttentionReason,
  type ChannelStatus,
  type UsageMonth,
} from '../domain/insights';

/** A channel as the system scope sees it (channels, stores and tenants have system read policies). Never its instance credentials. */
export interface AdminChannelBase {
  id: string;
  tenant: { id: string; name: string };
  store: { id: string; name: string; slug: string };
  name: string;
  integration: string;
  status: string;
  /** The channel's own WhatsApp number, when known. */
  phoneNumber: string | null;
  createdAt: Date;
}

/** What only the tenant's own scope can read: agents, conversations and messages have no system read policy. */
export interface AdminChannelActivity {
  channelId: string;
  agent: { id: string; name: string; active: boolean } | null;
  lastInboundAt: Date | null;
  /** Agent or staff. */
  lastOutboundAt: Date | null;
  /** Conversations waiting for a person (`human`). */
  humanConversations: number;
  unansweredConversations: number;
}

export interface AdminChannel extends AdminChannelBase, Omit<AdminChannelActivity, 'channelId'> {
  attention: boolean;
  /** Most severe first. */
  attentionReasons: AttentionReason[];
}

export interface AdminUsageTenant {
  id: string;
  name: string;
  status: string;
  subscription: { status: string; planKey: string | null } | null;
  aiJobs: { dead: number; failed: number };
}

export interface AdminAiUsageRow {
  tenant: { id: string; name: string; status: string };
  /** The tenant's plan today (plan history is not kept), also for past months. */
  plan: { key: string; name: string };
  aiReplies: { used: number; limit: number | null; percentUsed: number | null };
  designRuns: { used: number; limit: number | null; percentUsed: number | null };
  /** Jobs that ended `dead`/`failed` (last updated) in the month. */
  aiJobs: { dead: number; failed: number };
  estimatedCostCents: number;
}

export interface AdminAiUsage {
  month: string;
  periodStart: Date;
  periodEnd: Date;
  /** The assumed unit costs behind `estimatedCostCents`. */
  unitCostCents: { aiReply: number; designRun: number };
  totals: { tenants: number; aiReplies: number; designRuns: number; aiJobsDead: number; aiJobsFailed: number; estimatedCostCents: number };
  items: AdminAiUsageRow[];
}

/**
 * Cross-tenant reads for the channels and AI usage pages. The `system` methods run in the system scope; the `tenant` ones in
 * ONE tenant's scope (row-level security keeps conversations, messages, agents and design runs tenant-only).
 */
export interface AdminInsightsReader {
  /** System scope. */
  listChannels(filter: { status?: ChannelStatus; q?: string }): Promise<AdminChannelBase[]>;
  /** Tenant scope: the current tenant's channels. Unanswered = `ai` conversations whose last contact message is in [since, staleBefore] with nothing sent after it. */
  channelActivity(window: { since: Date; staleBefore: Date }): Promise<AdminChannelActivity[]>;
  /** System scope: every tenant, with its AI jobs that ended dead/failed in the month. */
  listUsageTenants(month: UsageMonth): Promise<AdminUsageTenant[]>;
  /** Tenant scope: the counters the plan allowance uses (agent replies, design runs) for the month. */
  tenantAiUsage(month: UsageMonth): Promise<{ aiReplies: number; designRuns: number }>;
}

export const ADMIN_INSIGHTS_READER = Symbol('AdminInsightsReader');

function oneOf<T extends string>(value: unknown, allowed: readonly T[], name: string): T | undefined {
  if (value === undefined || value === '') return undefined;
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) throw new ValidationError(`${name} must be one of: ${allowed.join(', ')}`);
  return value as T;
}

function flag(value: unknown, name: string): boolean {
  if (value === undefined || value === '' || value === 'false') return false;
  if (value === 'true') return true;
  throw new ValidationError(`${name} must be true or false`);
}

/** Every WhatsApp channel across tenants, the ones needing attention first. One short transaction per tenant that has channels. */
export class ListAdminChannels {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly reader: AdminInsightsReader,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async execute(input: Record<string, unknown>): Promise<Page<AdminChannel>> {
    const status = oneOf(input.status, CHANNEL_STATUSES, 'status');
    const onlyAttention = flag(input.attention, 'attention');
    const q = typeof input.q === 'string' && input.q.trim() ? input.q.trim().slice(0, 100) : undefined;
    const paging = parsePaging(input);
    const now = this.now().getTime();
    const window = { since: new Date(now - UNANSWERED_WINDOW_MS), staleBefore: new Date(now - UNANSWERED_AFTER_MS) };

    const channels = await this.runner.runAsSystem(() => this.reader.listChannels({ status, q }));
    const activity = new Map<string, AdminChannelActivity>();
    for (const tenantId of new Set(channels.map((channel) => channel.tenant.id))) {
      for (const row of await this.runner.run(tenantId, () => this.reader.channelActivity(window))) activity.set(row.channelId, row);
    }
    const rows = channels
      .map((channel): AdminChannel => {
        const found = activity.get(channel.id);
        const facts = {
          agent: found?.agent ?? null,
          lastInboundAt: found?.lastInboundAt ?? null,
          lastOutboundAt: found?.lastOutboundAt ?? null,
          humanConversations: found?.humanConversations ?? 0,
          unansweredConversations: found?.unansweredConversations ?? 0,
        };
        const attentionReasons = channelAttention({ status: channel.status, ...facts });
        return { ...channel, ...facts, attention: attentionReasons.length > 0, attentionReasons };
      })
      .filter((row) => !onlyAttention || row.attention)
      .sort(compareByAttention);
    return { items: rows.slice(paging.offset, paging.offset + paging.limit), total: rows.length };
  }
}

/** AI usage per tenant for a month (Brazil, UTC-3), heaviest first, with month totals over every tenant. */
export class GetAdminAiUsage {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly reader: AdminInsightsReader,
    private readonly catalog: PlanCatalog,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async execute(input: Record<string, unknown>): Promise<AdminAiUsage & { total: number }> {
    const month = parseUsageMonth(input.month, this.now());
    const paging = parsePaging(input);
    const [tenants, plans] = await this.runner.runAsSystem(async () => [await this.reader.listUsageTenants(month), await this.catalog.list()] as const);

    const rows: AdminAiUsageRow[] = [];
    for (const tenant of tenants) {
      const usage = await this.runner.run(tenant.id, () => this.reader.tenantAiUsage(month));
      rows.push(usageRow(tenant, usage, plans));
    }
    rows.sort(
      (a, b) =>
        b.aiReplies.used - a.aiReplies.used ||
        b.designRuns.used - a.designRuns.used ||
        b.aiJobs.dead + b.aiJobs.failed - (a.aiJobs.dead + a.aiJobs.failed) ||
        a.tenant.name.localeCompare(b.tenant.name),
    );
    const sum = (pick: (row: AdminAiUsageRow) => number) => rows.reduce((total, row) => total + pick(row), 0);
    return {
      month: month.month,
      periodStart: month.start,
      periodEnd: month.end,
      unitCostCents: { aiReply: ESTIMATED_COST_PER_AI_REPLY_CENTS, designRun: ESTIMATED_COST_PER_DESIGN_RUN_CENTS },
      totals: {
        tenants: rows.length,
        aiReplies: sum((row) => row.aiReplies.used),
        designRuns: sum((row) => row.designRuns.used),
        aiJobsDead: sum((row) => row.aiJobs.dead),
        aiJobsFailed: sum((row) => row.aiJobs.failed),
        estimatedCostCents: sum((row) => row.estimatedCostCents),
      },
      items: rows.slice(paging.offset, paging.offset + paging.limit),
      total: rows.length,
    };
  }
}

function usageRow(tenant: AdminUsageTenant, usage: { aiReplies: number; designRuns: number }, plans: readonly Plan[]): AdminAiUsageRow {
  const subscription = tenant.subscription ? { status: tenant.subscription.status as SubscriptionStatus, planKey: tenant.subscription.planKey } : null;
  const plan = effectivePlan(subscription, plans);
  return {
    tenant: { id: tenant.id, name: tenant.name, status: tenant.status },
    plan: { key: plan.key, name: plan.name },
    aiReplies: { used: usage.aiReplies, limit: plan.limits.aiRepliesPerMonth, percentUsed: percentUsed(usage.aiReplies, plan.limits.aiRepliesPerMonth) },
    designRuns: { used: usage.designRuns, limit: plan.limits.designRunsPerMonth, percentUsed: percentUsed(usage.designRuns, plan.limits.designRunsPerMonth) },
    aiJobs: tenant.aiJobs,
    estimatedCostCents: estimatedAiCostCents(usage.aiReplies, usage.designRuns),
  };
}
