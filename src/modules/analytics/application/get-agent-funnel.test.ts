import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { TenantTransactionRunner } from '../../../shared/application/tenant-transaction-runner.port';
import { ValidationError } from '../../../shared/domain/errors';
import { EMPTY_COUNTS, addDays, periodDays, todayInSaoPaulo, type AgentFunnelRow } from '../domain/agent-funnel';
import { GetAgentFunnel, type AgentFunnelQuery, type AgentFunnelReader } from './get-agent-funnel';

const runner: TenantTransactionRunner = {
  run: (_tenantId, work) => work(),
  runAsUser: (_userId, work) => work(),
  runAsSystem: (work) => work(),
};

const row = (name: string, counts: Partial<AgentFunnelRow>): AgentFunnelRow => ({ ...EMPTY_COUNTS, agentId: null, name, ...counts });

function setup(rows: AgentFunnelRow[] = [], now = new Date('2026-12-13T12:00:00Z')) {
  const queries: AgentFunnelQuery[] = [];
  const reader: AgentFunnelReader = { read: (query) => (queries.push(query), Promise.resolve(rows)) };
  return { useCase: new GetAgentFunnel(runner, reader, () => now), queries };
}

const STORE = '11111111-1111-4111-8111-111111111111';

describe('GetAgentFunnel', () => {
  it('defaults to the last 30 days ending today in São Paulo', async () => {
    // 01:00 UTC on the 13th is still the 12th in São Paulo (UTC-3)
    const { useCase, queries } = setup([], new Date('2026-12-13T01:00:00Z'));
    const result = await useCase.execute('t', {});
    assert.deepEqual([result.from, result.to], ['2026-11-13', '2026-12-12']);
    assert.equal(periodDays(result.from, result.to), 30);
    assert.deepEqual(queries, [{ from: result.from, to: result.to }]);
  });

  it('ends today when only `from` is given, and spans 30 days back when only `to` is given', async () => {
    const { useCase } = setup();
    const fromOnly = await useCase.execute('t', { from: '2026-12-01' });
    assert.deepEqual([fromOnly.from, fromOnly.to], ['2026-12-01', '2026-12-13']);
    const toOnly = await useCase.execute('t', { to: '2026-03-31' });
    assert.deepEqual([toOnly.from, toOnly.to], ['2026-03-02', '2026-03-31']);
  });

  it('accepts a one-day period and exactly 366 days, and rejects 367', async () => {
    const { useCase } = setup();
    assert.equal((await useCase.execute('t', { from: '2026-12-01', to: '2026-12-01' })).from, '2026-12-01');
    const longest = await useCase.execute('t', { from: addDays('2026-12-01', -365), to: '2026-12-01' });
    assert.equal(periodDays(longest.from, longest.to), 366);
    await assert.rejects(() => useCase.execute('t', { from: addDays('2026-12-01', -366), to: '2026-12-01' }), ValidationError);
  });

  it('rejects inverted periods, impossible dates and malformed input', async () => {
    const { useCase, queries } = setup();
    for (const input of [
      { from: '2026-12-10', to: '2026-12-09' },
      { from: '2026-02-30' },
      { from: '13/12/2026' },
      { to: '2026-13-01' },
      { from: 20261201 },
      { storeId: 'not-a-uuid' },
      { from: '2099-01-01' },
    ]) {
      await assert.rejects(() => useCase.execute('t', input), ValidationError, JSON.stringify(input));
    }
    assert.equal(queries.length, 0, 'nothing is read for invalid input');
  });

  it('passes the store filter, ignores blanks, and totals the agents', async () => {
    const { useCase, queries } = setup([
      row('Ana', { agentId: STORE, conversations: 10, answered: 9, orders: 3, paidOrders: 2, revenueCents: 15_000, refundedCents: 500, aiReplies: 40 }),
      row('Sem agente', { conversations: 2, handedOff: 1, customRequests: 1, quotesApproved: 1, orders: 1, aiReplies: 0 }),
    ]);
    const result = await useCase.execute('t', { from: '', to: '', storeId: STORE });
    assert.equal(queries[0]!.storeId, STORE);
    assert.deepEqual(result.total, { ...EMPTY_COUNTS, conversations: 12, answered: 9, handedOff: 1, customRequests: 1, quotesApproved: 1, orders: 4, paidOrders: 2, revenueCents: 15_000, refundedCents: 500, aiReplies: 40 });
    assert.equal(result.agents.length, 2);
    const { useCase: blank, queries: blankQueries } = setup();
    await blank.execute('t', { storeId: '' });
    assert.equal(blankQueries[0]!.storeId, undefined);
  });

  it('tells today on the São Paulo calendar', () => {
    assert.equal(todayInSaoPaulo(new Date('2026-12-13T02:59:00Z')), '2026-12-12');
    assert.equal(todayInSaoPaulo(new Date('2026-12-13T03:00:00Z')), '2026-12-13');
  });
});
