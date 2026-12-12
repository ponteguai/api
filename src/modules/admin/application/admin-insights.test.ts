import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { TenantTransactionRunner } from '../../../shared/application/tenant-transaction-runner.port';
import { ValidationError } from '../../../shared/domain/errors';
import { NO_LIMITS, type Plan } from '../../billing/domain/plans';
import { channelAttention, parseUsageMonth, percentUsed } from '../domain/insights';
import { GetAdminAiUsage, ListAdminChannels, type AdminChannelActivity, type AdminChannelBase, type AdminInsightsReader, type AdminUsageTenant } from './admin-insights';

const NOW = new Date('2026-12-11T12:00:00Z');
const T1 = '00000000-0000-4000-8000-000000000001';
const T2 = '00000000-0000-4000-8000-000000000002';

/** Records the scope each read ran in: the tenant-only reads must never run in the system scope. */
function fakeRunner() {
  let scope = 'none';
  const scopes: string[] = [];
  const enter = async <T>(next: string, work: () => Promise<T>) => {
    scope = next;
    scopes.push(next);
    try {
      return await work();
    } finally {
      scope = 'none';
    }
  };
  const runner: TenantTransactionRunner = {
    run: (tenantId, work) => enter(tenantId, work),
    runAsUser: (userId, work) => enter(`user:${userId}`, work),
    runAsSystem: (work) => enter('system', work),
  };
  return { runner, scopes, current: () => scope };
}

const channel = (id: string, tenantId: string, tenantName: string, status = 'connected'): AdminChannelBase => ({
  id,
  tenant: { id: tenantId, name: tenantName },
  store: { id: `store-${tenantId}`, name: 'Loja', slug: 'loja' },
  name: `Canal ${id}`,
  integration: 'baileys',
  status,
  phoneNumber: null,
  createdAt: NOW,
});

const activity = (channelId: string, overrides: Partial<AdminChannelActivity> = {}): AdminChannelActivity => ({
  channelId,
  agent: { id: `agent-${channelId}`, name: 'Ana', active: true },
  lastInboundAt: null,
  lastOutboundAt: null,
  humanConversations: 0,
  unansweredConversations: 0,
  ...overrides,
});

function channelsFixture(channels: AdminChannelBase[], byTenant: Record<string, AdminChannelActivity[]>) {
  const { runner, scopes, current } = fakeRunner();
  const windows: { since: Date; staleBefore: Date }[] = [];
  const reader: Pick<AdminInsightsReader, 'listChannels' | 'channelActivity'> = {
    listChannels: async () => {
      assert.equal(current(), 'system');
      return channels;
    },
    channelActivity: async (window) => {
      windows.push(window);
      return byTenant[current()] ?? [];
    },
  };
  return { scopes, windows, useCase: new ListAdminChannels(runner, reader as AdminInsightsReader, () => NOW) };
}

describe('channelAttention', () => {
  it('lists every reason, most severe first, and none for a healthy channel', () => {
    assert.deepEqual(channelAttention({ status: 'connected', agent: { active: true }, unansweredConversations: 0 }), []);
    assert.deepEqual(channelAttention({ status: 'disconnected', agent: null, unansweredConversations: 2 }), ['disconnected', 'no_agent', 'agent_not_answering']);
    assert.deepEqual(channelAttention({ status: 'connecting', agent: { active: false }, unansweredConversations: 0 }), ['agent_inactive']);
  });
});

describe('ListAdminChannels', () => {
  it('reads channels in the system scope and activity in each tenant scope, attention first', async () => {
    const f = channelsFixture(
      [channel('a', T1, 'Alfa'), channel('b', T1, 'Alfa', 'disconnected'), channel('c', T2, 'Beta'), channel('d', T2, 'Beta')],
      { [T1]: [activity('a'), activity('b')], [T2]: [activity('c', { unansweredConversations: 1, humanConversations: 3 }), activity('d', { agent: null })] },
    );
    const page = await f.useCase.execute({});
    assert.deepEqual(f.scopes, ['system', T1, T2]);
    assert.deepEqual(page.items.map((row) => [row.id, row.attentionReasons]), [
      ['b', ['disconnected']],
      ['d', ['no_agent']],
      ['c', ['agent_not_answering']],
      ['a', []],
    ]);
    assert.equal(page.total, 4);
    assert.equal(page.items[2]!.humanConversations, 3);
    assert.deepEqual(f.windows[0], { since: new Date('2026-12-10T12:00:00Z'), staleBefore: new Date('2026-12-11T11:45:00Z') });
  });

  it('filters to the channels needing attention and paginates after sorting', async () => {
    const f = channelsFixture([channel('a', T1, 'Alfa'), channel('b', T1, 'Alfa', 'disconnected'), channel('c', T1, 'Alfa')], { [T1]: [activity('a'), activity('b'), activity('c', { agent: { id: 'x', name: 'X', active: false } })] });
    const page = await f.useCase.execute({ attention: 'true', limit: '1', offset: '1' });
    assert.deepEqual([page.items.map((row) => row.id), page.total], [['c'], 2]);
  });

  it('treats a channel without activity rows as having no agent', async () => {
    const f = channelsFixture([channel('a', T1, 'Alfa')], {});
    const [row] = (await f.useCase.execute({})).items;
    assert.deepEqual([row!.agent, row!.attention, row!.attentionReasons], [null, true, ['no_agent']]);
  });

  it('rejects an unknown status or attention value', async () => {
    const f = channelsFixture([], {});
    await assert.rejects(f.useCase.execute({ status: 'broken' }), ValidationError);
    await assert.rejects(f.useCase.execute({ attention: 'yes' }), ValidationError);
  });
});

const plan = (key: string, overrides: Partial<Plan> = {}): Plan => ({
  id: key,
  key,
  name: key.toUpperCase(),
  description: null,
  feeBps: 0,
  limits: NO_LIMITS,
  trialDays: 0,
  isDefault: false,
  status: 'active',
  sortOrder: 0,
  stripeProductId: null,
  prices: [],
  ...overrides,
});
const PLANS = [plan('free', { isDefault: true, limits: { ...NO_LIMITS, aiRepliesPerMonth: 100, designRunsPerMonth: 2 } }), plan('pro')];

function usageFixture(tenants: AdminUsageTenant[], usage: Record<string, { aiReplies: number; designRuns: number }>) {
  const { runner, scopes, current } = fakeRunner();
  const months: string[] = [];
  const reader: Pick<AdminInsightsReader, 'listUsageTenants' | 'tenantAiUsage'> = {
    listUsageTenants: async (month) => {
      assert.equal(current(), 'system');
      months.push(month.month);
      return tenants;
    },
    tenantAiUsage: async () => usage[current()] ?? { aiReplies: 0, designRuns: 0 },
  };
  const catalog = { list: async () => PLANS, getByKey: async (key: string) => PLANS.find((p) => p.key === key) ?? null, invalidate: () => undefined };
  return { scopes, months, useCase: new GetAdminAiUsage(runner, reader as AdminInsightsReader, catalog as never, () => NOW) };
}

const tenant = (id: string, name: string, subscription: AdminUsageTenant['subscription'] = null, aiJobs = { dead: 0, failed: 0 }): AdminUsageTenant => ({ id, name, status: 'active', subscription, aiJobs });

describe('GetAdminAiUsage', () => {
  it('ranks tenants by usage with plan limits, percentages, estimated cost and month totals', async () => {
    const f = usageFixture(
      [tenant(T1, 'Alfa', null, { dead: 1, failed: 2 }), tenant(T2, 'Beta', { status: 'active', planKey: 'pro' })],
      { [T1]: { aiReplies: 85, designRuns: 2 }, [T2]: { aiReplies: 300, designRuns: 1 } },
    );
    const usage = await f.useCase.execute({ month: '2026-11' });
    assert.deepEqual(f.scopes, ['system', T1, T2]);
    assert.deepEqual(f.months, ['2026-11']);
    assert.equal(usage.periodStart.toISOString(), '2026-11-01T03:00:00.000Z');
    assert.deepEqual(usage.items.map((row) => [row.tenant.name, row.plan.key, row.aiReplies, row.designRuns.percentUsed, row.estimatedCostCents]), [
      ['Beta', 'pro', { used: 300, limit: null, percentUsed: null }, null, 300 * 2 + 30],
      ['Alfa', 'free', { used: 85, limit: 100, percentUsed: 85 }, 100, 85 * 2 + 2 * 30],
    ]);
    assert.deepEqual(usage.totals, { tenants: 2, aiReplies: 385, designRuns: 3, aiJobsDead: 1, aiJobsFailed: 2, estimatedCostCents: 630 + 230 });
    assert.deepEqual(usage.unitCostCents, { aiReply: 2, designRun: 30 });
    assert.equal(usage.total, 2);
  });

  it('pages the ranking but keeps the totals of every tenant', async () => {
    const f = usageFixture([tenant(T1, 'Alfa'), tenant(T2, 'Beta')], { [T1]: { aiReplies: 1, designRuns: 0 }, [T2]: { aiReplies: 5, designRuns: 0 } });
    const usage = await f.useCase.execute({ limit: '1', offset: '1' });
    assert.deepEqual([usage.month, usage.items.map((row) => row.tenant.name), usage.totals.aiReplies, usage.total], ['2026-12', ['Alfa'], 6, 2]);
  });

  it('falls back to the default plan when the subscription is not entitled', async () => {
    const f = usageFixture([tenant(T1, 'Alfa', { status: 'canceled', planKey: 'pro' })], { [T1]: { aiReplies: 150, designRuns: 0 } });
    const [row] = (await f.useCase.execute({})).items;
    assert.deepEqual([row!.plan.key, row!.aiReplies.percentUsed], ['free', 150]);
  });

  it('rejects a malformed or future month', async () => {
    const f = usageFixture([], {});
    await assert.rejects(f.useCase.execute({ month: '2026-13' }), ValidationError);
    await assert.rejects(f.useCase.execute({ month: '2027-01' }), ValidationError);
  });
});

describe('parseUsageMonth / percentUsed', () => {
  it('uses the Brazilian calendar month (UTC-3)', () => {
    assert.equal(parseUsageMonth(undefined, new Date('2026-12-01T02:59:00Z')).month, '2026-11');
    assert.deepEqual(parseUsageMonth('2026-12', NOW), { month: '2026-12', start: new Date('2026-12-01T03:00:00Z'), end: new Date('2027-01-01T03:00:00Z') });
  });

  it('floors the percentage and handles unlimited and zero limits', () => {
    assert.deepEqual([percentUsed(79, 99), percentUsed(5, null), percentUsed(0, 0), percentUsed(1, 0)], [79, null, 0, 100]);
  });
});
