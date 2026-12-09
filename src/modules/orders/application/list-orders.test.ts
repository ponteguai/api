import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { TenantTransactionRunner } from '../../../shared/application/tenant-transaction-runner.port';
import { ValidationError } from '../../../shared/domain/errors';
import type { OrderListFilter, OrderRepository } from './ports';
import { ListOrders } from './use-cases';

const runner: TenantTransactionRunner = { run: (_tenant, work) => work(), runAsUser: (_user, work) => work(), runAsSystem: (work) => work() };
const TENANT = '3f2c1d0e-8a7b-4c6d-9e5f-0a1b2c3d4e5f';

function listing() {
  const seen: OrderListFilter[] = [];
  const orders = { list: async (filter: OrderListFilter) => (seen.push(filter), []), count: async () => 7 } as unknown as OrderRepository;
  return { seen, useCase: new ListOrders(runner, orders) };
}

describe('ListOrders test filter', () => {
  it('lists everything by default, and passes `exclude` / `only` to the repository (the total follows the same filter)', async () => {
    const { seen, useCase } = listing();
    await useCase.execute(TENANT, {});
    await useCase.execute(TENANT, { test: 'all' });
    await useCase.execute(TENANT, { test: 'exclude' });
    await useCase.execute(TENANT, { test: 'only' });
    assert.deepEqual(seen.map((filter) => filter.test), [undefined, undefined, 'exclude', 'only']);
  });

  it('rejects anything else with a validation error', async () => {
    const { useCase } = listing();
    for (const bad of ['true', 'live', 'ONLY', '']) await assert.rejects(useCase.execute(TENANT, { test: bad }), /test must be one of: all, exclude, only/, bad);
  });
});

describe('ListOrders filters used by the MCP server (payment status and period)', () => {
  it('passes the payment status and the period on, parsing dates', async () => {
    const { seen, useCase } = listing();
    const page = await useCase.execute(TENANT, { paymentStatus: 'partially_refunded', from: '2026-05-01', to: '2026-06-01T00:00:00Z', limit: 500 });
    assert.equal(page.total, 7);
    assert.equal(seen[0]!.paymentStatus, 'partially_refunded');
    assert.equal(seen[0]!.from!.toISOString(), '2026-05-01T00:00:00.000Z');
    assert.equal(seen[0]!.to!.toISOString(), '2026-06-01T00:00:00.000Z');
    assert.equal(seen[0]!.limit, 100, 'the page size stays capped');
  });

  it('rejects unknown payment statuses, malformed dates and a reversed period', async () => {
    const { useCase } = listing();
    await assert.rejects(useCase.execute(TENANT, { paymentStatus: 'maybe' }), ValidationError);
    await assert.rejects(useCase.execute(TENANT, { from: 'yesterday' }), ValidationError);
    await assert.rejects(useCase.execute(TENANT, { from: '2026-06-01', to: '2026-05-01' }), /from must not be after to/);
  });

  it('keeps working without the new filters (the dashboard contract)', async () => {
    const { seen, useCase } = listing();
    await useCase.execute(TENANT, { status: 'paid', q: ' maria ' });
    assert.deepEqual([seen[0]!.status, seen[0]!.search, seen[0]!.paymentStatus, seen[0]!.from, seen[0]!.to], ['paid', 'maria', undefined, undefined, undefined]);
  });
});
