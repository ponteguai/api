import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { eq } from 'drizzle-orm';
import * as schema from '../../../shared/infrastructure/persistence/schema';
import { createSeedKit } from '../../../shared/infrastructure/persistence/testing/seed';
import { CreateCustomer } from '../../customers/application/use-cases';
import { DrizzleCustomerRepository } from '../../customers/infrastructure/drizzle-customer.repository';
import { CreateStore } from '../../tenancy/application/use-cases';
import { DrizzleStoreRepository } from '../../tenancy/infrastructure/drizzle-repositories';
import { GetAgentFunnel } from '../application/get-agent-funnel';
import { EMPTY_COUNTS } from '../domain/agent-funnel';
import { DrizzleAgentFunnelReader } from './drizzle-agent-funnel.reader';

const url = process.env.TEST_DATABASE_URL;

// The period under test is 2026-12-01..2026-12-07 on the São Paulo calendar (UTC-3): it starts at 03:00Z on the 1st and ends before 03:00Z on the 8th
const FROM = '2026-12-01';
const TO = '2026-12-07';
const at = (iso: string) => new Date(iso);
const BEFORE = '2026-12-01T02:59:59Z';
const START = '2026-12-01T03:00:00Z';
const LAST_SECOND = '2026-12-08T02:59:59Z';
const AFTER = '2026-12-08T03:00:00Z';

describe('agent funnel against a migrated database', { skip: url ? false : 'TEST_DATABASE_URL is not set' }, () => {
  let kit: ReturnType<typeof createSeedKit>;
  let db: ReturnType<typeof createSeedKit>['db'];

  before(() => {
    kit = createSeedKit(url!);
    db = kit.db;
  });
  after(() => kit.close());

  const funnel = (tenantId: string, input: { from?: string; to?: string; storeId?: string } = { from: FROM, to: TO }) => new GetAgentFunnel(db, new DrizzleAgentFunnelReader(db)).execute(tenantId, input);

  async function seed() {
    const base = await kit.tenant('Funnel Co');
    const tenantId = base.tenant.id;
    const store1 = base.store.id;
    const store2 = (await new CreateStore(db, new DrizzleStoreRepository(db)).execute(tenantId, { name: 'Loja 2', slug: `s-${randomUUID().slice(0, 8)}` })).id;
    const customerId = (await new CreateCustomer(db, new DrizzleCustomerRepository(db)).execute(tenantId, { name: 'Maria', email: `m-${randomUUID().slice(0, 8)}@example.com` })).id;

    const insertAgent = async (name: string) => (await db.tx.insert(schema.agents).values({ tenantId, name }).returning())[0]!.id;
    const insertChannel = async (storeId: string, agentId: string | null) =>
      (await db.tx.insert(schema.channels).values({ tenantId, storeId, name: 'Vendas', provider: 'evolution', integration: 'baileys', instanceName: `ch-${randomUUID().slice(0, 12)}`, webhookSecretHash: 'x', agentId }).returning())[0]!.id;
    let phone = 5_511_900_000_000;
    const conversation = async (channelId: string, createdAt: string, status: 'ai' | 'human' | 'closed' = 'ai') =>
      (await db.tx.insert(schema.conversations).values({ tenantId, channelId, contactPhone: String(++phone), status, createdAt: at(createdAt) }).returning())[0]!.id;
    const message = (conversationId: string, direction: 'in' | 'out', sender: 'contact' | 'agent' | 'staff', createdAt: string) =>
      db.tx.insert(schema.messages).values({ tenantId, conversationId, direction, sender, body: 'oi', createdAt: at(createdAt) });
    const order = async (conversationId: string | null, values: Partial<typeof schema.orders.$inferInsert>) =>
      (await db.tx.insert(schema.orders).values({ tenantId, storeId: store1, customerId, status: 'paid', totalCents: 10_000, conversationId, source: 'agent', ...values }).returning())[0]!.id;
    const request = (conversationId: string, status: 'pending' | 'approved' | 'rejected', orderId: string | null = null) =>
      db.tx.insert(schema.orderRequests).values({ tenantId, storeId: store1, conversationId, contactPhone: '5511900000000', items: [{ description: 'Caneca', quantity: 1 }], status, orderId });

    await db.run(tenantId, async () => {
      const ana = await insertAgent('Ana');
      const bia = await insertAgent('Bia');
      const caio = await insertAgent('Caio');
      const anaChannel = await insertChannel(store1, ana);
      const biaChannel = await insertChannel(store2, bia);
      const caioChannel = await insertChannel(store1, caio);
      const loneChannel = await insertChannel(store1, null);
      const paidAt = at('2026-12-09T12:00:00Z');

      // Ana: answered, then staff wrote; a paid order with a partial refund, a cancelled one, a test one, and an approved quote still unpaid
      const a1 = await conversation(anaChannel, '2026-12-02T12:00:00Z');
      await message(a1, 'in', 'contact', '2026-12-02T12:00:00Z');
      await message(a1, 'out', 'agent', '2026-12-02T12:01:00Z');
      await message(a1, 'out', 'agent', '2026-12-02T12:02:00Z');
      await message(a1, 'out', 'staff', '2026-12-02T13:00:00Z');
      await order(a1, { totalCents: 10_000, refundedCents: 2_500, paidAt });
      await order(a1, { status: 'cancelled', totalCents: 4_000, paidAt: null });
      await order(a1, { totalCents: 9_999, isTest: true, paidAt });
      await request(a1, 'approved', await order(a1, { status: 'pending_payment', totalCents: 8_000, paidAt: null, source: 'quote' }));
      // Ana: handed over by status, never answered by the agent; a pending request
      const a2 = await conversation(anaChannel, START, 'human');
      await message(a2, 'in', 'contact', START);
      await request(a2, 'pending');
      // Ana: answered, nothing else (the agent's inbound-only and staff messages do not count as replies)
      const a3 = await conversation(anaChannel, '2026-12-05T12:00:00Z', 'closed');
      await message(a3, 'out', 'agent', '2026-12-05T12:01:00Z');
      // Ana: started before the period: out of the cohort (and its paid order), but its reply inside the period counts as an AI reply
      const a4 = await conversation(anaChannel, BEFORE);
      await message(a4, 'out', 'agent', BEFORE);
      await message(a4, 'out', 'agent', '2026-12-03T10:00:00Z');
      await order(a4, { totalCents: 77_000, paidAt });
      // Ana: started on the last second of the period
      const a5 = await conversation(anaChannel, LAST_SECOND);
      await message(a5, 'out', 'agent', LAST_SECOND);
      await order(a5, { totalCents: 5_000, paidAt });
      // Ana: started right after the period; its reply is out too
      const a6 = await conversation(anaChannel, AFTER);
      await message(a6, 'out', 'agent', AFTER);
      await order(a6, { totalCents: 55_000, paidAt });

      // Bia: another store
      const b1 = await conversation(biaChannel, '2026-12-03T12:00:00Z');
      await message(b1, 'out', 'agent', '2026-12-03T12:01:00Z');
      await order(b1, { storeId: store2, totalCents: 3_000, paidAt });

      // Caio: only a reply inside the period to an older conversation
      const c1 = await conversation(caioChannel, '2026-11-20T12:00:00Z');
      await message(c1, 'out', 'agent', '2026-12-04T12:00:00Z');

      // No agent: handed over, an approved quote that was paid
      const n1 = await conversation(loneChannel, '2026-12-04T12:00:00Z', 'human');
      await request(n1, 'approved', await order(n1, { totalCents: 7_000, paidAt, source: 'quote' }));
      // An order without a conversation (a storefront order) is nobody's
      await order(null, { source: 'storefront', totalCents: 99_000, paidAt });
    });
    return { tenantId, store1, store2 };
  }

  const byName = (agents: Awaited<ReturnType<typeof funnel>>['agents'], name: string) => agents.find((agent) => agent.name === name);

  it('counts the funnel of each agent for the conversations started in the period', async () => {
    const { tenantId } = await seed();
    const result = await funnel(tenantId);
    assert.deepEqual([result.from, result.to], [FROM, TO]);
    assert.deepEqual(result.agents.map((agent) => agent.name), ['Ana', 'Bia', 'Sem agente', 'Caio'], 'most conversations first, then most replies');

    assert.deepEqual(byName(result.agents, 'Ana'), {
      agentId: result.agents[0]!.agentId,
      name: 'Ana',
      conversations: 4,
      answered: 3,
      handedOff: 2,
      customRequests: 2,
      quotesApproved: 1,
      orders: 3,
      paidOrders: 2,
      revenueCents: 7_500 + 5_000,
      refundedCents: 2_500,
      aiReplies: 5,
    });
    assert.deepEqual(byName(result.agents, 'Bia'), { ...EMPTY_COUNTS, agentId: result.agents[1]!.agentId, name: 'Bia', conversations: 1, answered: 1, orders: 1, paidOrders: 1, revenueCents: 3_000, aiReplies: 1 });
    assert.deepEqual(byName(result.agents, 'Sem agente'), { ...EMPTY_COUNTS, agentId: null, name: 'Sem agente', conversations: 1, handedOff: 1, customRequests: 1, quotesApproved: 1, orders: 1, paidOrders: 1, revenueCents: 7_000 });
    assert.deepEqual(byName(result.agents, 'Caio'), { ...EMPTY_COUNTS, agentId: result.agents[3]!.agentId, name: 'Caio', aiReplies: 1 });

    assert.deepEqual(result.total, { ...EMPTY_COUNTS, conversations: 6, answered: 4, handedOff: 3, customRequests: 3, quotesApproved: 2, orders: 5, paidOrders: 4, revenueCents: 12_500 + 3_000 + 7_000, refundedCents: 2_500, aiReplies: 7 });
  });

  it('filters by store', async () => {
    const { tenantId, store1, store2 } = await seed();
    const one = await funnel(tenantId, { from: FROM, to: TO, storeId: store1 });
    assert.deepEqual(one.agents.map((agent) => agent.name), ['Ana', 'Sem agente', 'Caio']);
    assert.equal(one.total.conversations, 5);
    const two = await funnel(tenantId, { from: FROM, to: TO, storeId: store2 });
    assert.deepEqual(two.agents.map((agent) => agent.name), ['Bia']);
    assert.equal(two.total.revenueCents, 3_000);
    assert.deepEqual((await funnel(tenantId, { from: FROM, to: TO, storeId: randomUUID() })).agents, []);
  });

  it('moves the conversations of a deleted agent to "Sem agente"', async () => {
    const { tenantId } = await seed();
    await db.run(tenantId, () => db.tx.delete(schema.agents).where(eq(schema.agents.name, 'Bia')));
    const result = await funnel(tenantId);
    assert.equal(byName(result.agents, 'Bia'), undefined);
    assert.deepEqual(
      [byName(result.agents, 'Sem agente')!.conversations, byName(result.agents, 'Sem agente')!.revenueCents, byName(result.agents, 'Sem agente')!.aiReplies],
      [2, 10_000, 1],
    );
  });

  it('never shows another tenant\'s data, and drops an order from the funnel once its conversation is gone', async () => {
    const { tenantId } = await seed();
    const other = await seed();
    const before = await funnel(tenantId);
    await db.run(other.tenantId, () => db.tx.delete(schema.conversations));
    assert.deepEqual(await funnel(tenantId), before, 'another tenant erasing its conversations changes nothing here');
    assert.deepEqual((await funnel(other.tenantId)).agents, []);
  });

  it('is empty for a period without conversations', async () => {
    const { tenantId } = await seed();
    const result = await funnel(tenantId, { from: '2026-01-01', to: '2026-01-31' });
    assert.deepEqual(result.agents, []);
    assert.deepEqual(result.total, { ...EMPTY_COUNTS });
  });
});
