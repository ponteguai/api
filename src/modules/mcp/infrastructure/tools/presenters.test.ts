import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { McpUseCases } from '../../application/use-cases';
import type { ToolContext } from '../../application/tool';
import type { OrderSummary } from '../../../orders/application/ports';
import type { OrderDetail } from '../../../orders/application/use-cases';
import { newStore } from '../../../tenancy/domain/tenancy';
import { buildTools } from './index';
import { presentOrderChange, presentOrderDetail, presentOrderSummary, presentStore } from './presenters';

const ID = '33333333-3333-4333-8333-333333333333';
const NOW = new Date('2026-05-01T12:00:00Z');

const summary = (isTest: boolean): OrderSummary => ({ id: ID, storeId: ID, storeName: 'Loja', customerId: ID, customerName: 'Maria', status: 'paid', totalCents: 1_000, refundedCents: 0, paidAt: NOW, isTest, createdAt: NOW });
const detail = (isTest: boolean): OrderDetail => ({
  id: ID, tenantId: ID, storeId: ID, customerId: ID, status: 'paid', totalCents: 1_000, notes: null, shippingAddress: null, items: [], shipments: [],
  paidAt: NOW, refundedCents: 0, isTest, createdAt: NOW, updatedAt: NOW, customer: null, store: null,
});

describe('MCP presenters: test mode', () => {
  it('orders carry isTest in lists, details and status changes', () => {
    assert.equal(presentOrderSummary(summary(true)).isTest, true);
    assert.equal(presentOrderSummary(summary(false)).isTest, false);
    assert.equal(presentOrderDetail(detail(true), { shipmentEvents: new Map(), payments: [], refunds: [] }).isTest, true);
    assert.equal(presentOrderChange({ id: ID, status: 'paid', isTest: true, totalCents: 1, paidAt: NOW, updatedAt: NOW }).isTest, true);
  });

  it('stores carry paymentsMode (test, live or none)', () => {
    const store = newStore({ id: ID, tenantId: ID, name: 'Loja', slug: 'loja-x' }, NOW);
    for (const paymentsMode of ['test', 'live', 'none'] as const) assert.equal(presentStore({ ...store, paymentsMode }).paymentsMode, paymentsMode);
  });
});

describe('MCP tools: test mode', () => {
  const context = { company: { id: ID }, user: {}, clientId: 'c' } as unknown as ToolContext;

  it('list_orders accepts test = all | exclude | only, rejects anything else, and hands it to the use case', async () => {
    const seen: Record<string, unknown>[] = [];
    const useCases = { listOrders: { execute: (_tenant: string, filter: Record<string, unknown>) => (seen.push(filter), Promise.resolve({ items: [summary(true)], total: 1 })) } } as unknown as McpUseCases;
    const tool = buildTools(useCases, { platformDomain: undefined }).find((candidate) => candidate.name === 'list_orders')!;

    for (const test of ['all', 'exclude', 'only']) assert.equal(tool.input.safeParse({ test }).success, true, test);
    for (const bad of ['live', 'true', 1, '']) assert.equal(tool.input.safeParse({ test: bad }).success, false, String(bad));
    assert.equal(tool.input.safeParse({}).success, true, 'optional: omitting it lists everything');

    const output = (await tool.run(context, tool.input.parse({ test: 'only' }) as never)) as { items: { isTest: boolean }[] };
    assert.equal(seen[0]!.test, 'only');
    assert.equal(output.items[0]!.isTest, true);
    await tool.run(context, tool.input.parse({}) as never);
    assert.ok(!('test' in seen[1]!), 'not sent when the caller did not give it');
    assert.match(tool.description, /isTest/);
  });
});
