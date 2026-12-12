import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { eq, sql } from 'drizzle-orm';
import { ConflictError, NotFoundError, PlanLimitError, ValidationError } from '../../../shared/domain/errors';
import { requestContext } from '../../../shared/infrastructure/observability/request-context';
import * as schema from '../../../shared/infrastructure/persistence/schema';
import { causedBy, createSeedKit } from '../../../shared/infrastructure/persistence/testing/seed';
import { AUDIT_ACTIONS } from '../../audit/domain/audit';
import { CreateChannel } from '../../assistant/application/management-use-cases';
import type { MessagingGateway } from '../../assistant/application/ports';
import { DrizzleAiJobQueue, DrizzleAiJobRepository } from '../../assistant/infrastructure/drizzle-ai-job.repository';
import { DrizzleChannelRepository, DrizzleConversationRepository } from '../../assistant/infrastructure/drizzle-assistant.repositories';
import { DrizzleAuditLogReader, DrizzleAuditLogger } from '../../audit/infrastructure/drizzle-audit';
import { PlanEntitlements } from '../../billing/application/entitlements';
import { DrizzlePlanGrantRepository } from '../../billing/infrastructure/drizzle-plan-grant-repository';
import { DrizzleFeePeriodRepository, DrizzleSubscriptionRepository, DrizzleUsageRepository } from '../../billing/infrastructure/drizzle-repositories';
import type { PlanGrant } from '../../billing/domain/plan-grant';
import { NO_LIMITS, type Plan } from '../../billing/domain/plans';
import { planFixture, priceFixture, testCatalog } from '../../billing/infrastructure/testing/in-memory-plans';
import { ResolveStorefront } from '../../domains/application/use-cases';
import { DrizzleStoreDomainRepository, DrizzleStorefrontDirectory } from '../../domains/infrastructure/drizzle-domain.repositories';
import { ResolveTenantAccess } from '../../identity/application/account-use-cases';
import { DrizzleMembershipRepository } from '../../identity/infrastructure/drizzle-identity.repositories';
import { DrizzleShipmentNotificationReader } from '../../orders/infrastructure/drizzle-notifications';
import { CreateOrderShareLink, OrderAccess, StoreLocator } from '../../storefront/application/use-cases';
import { DrizzleOrderAccessRepository } from '../../storefront/infrastructure/drizzle-storefront.repositories';
import {
  GetAdminOverview,
  GetAdminTenant,
  ListAdminAiJobs,
  ListAdminDomains,
  ListAdminFeePeriods,
  ListAdminRefunds,
  ListAdminTenants,
  RetryAdminAiJob,
  SuspendTenant,
  UnsuspendTenant,
} from '../application/admin';
import { GetTenantPlanGrants, GrantPlan, RevokePlanGrant } from '../application/plan-grants';
import { AnnouncementDispatcher } from '../../announcements/application/announcement-dispatcher';
import { CreateAnnouncement, GetAnnouncement, SendAnnouncement, UpdateAnnouncement } from '../../announcements/application/announcement-use-cases';
import { DrizzleAnnouncementRepository } from '../../announcements/infrastructure/drizzle-announcement.repository';
import { DrizzleAdminReader } from './drizzle-admin.reader';
import { GetTenantDeletion, RequestTenantDeletion, RunTenantDeletion } from '../application/tenant-deletion';
import { DrizzleTenantDeletionRepository, TENANT_TABLES_IN_DELETE_ORDER } from './drizzle-tenant-deletion.repository';
import { GetAdminAiUsage, ListAdminChannels } from '../application/admin-insights';
import { DrizzleAdminInsightsReader } from './drizzle-admin-insights.reader';
import { SearchAdmin } from '../application/admin-search';
import { DrizzleAdminSearchReader } from './drizzle-admin-search.reader';

const url = process.env.TEST_DATABASE_URL;

const PLANS: Plan[] = [
  planFixture('free', { isDefault: true, name: 'Free', feeBps: 200, limits: { stores: 1, members: 2 } }),
  planFixture('pro', { name: 'Pro', feeBps: 100, limits: { stores: 5, members: 10 }, prices: [priceFixture('price_pro', 9_900)] }),
];
const CATALOG = testCatalog(PLANS).catalog;

const gateway: MessagingGateway = {
  createInstance: () => Promise.resolve({ qrBase64: null, pairingCode: null }),
  connect: () => Promise.resolve({ qrBase64: null, pairingCode: null }),
  getState: () => Promise.resolve('open'),
  sendText: () => Promise.resolve({ providerMessageId: null }),
  sendImage: () => Promise.resolve({ providerMessageId: null }),
  deleteInstance: () => Promise.resolve(),
};

describe('platform admin against a migrated database', { skip: url ? false : 'TEST_DATABASE_URL is not set' }, () => {
  let kit: ReturnType<typeof createSeedKit>;
  let db: ReturnType<typeof createSeedKit>['db'];
  let reader: DrizzleAdminReader;
  let audit: DrizzleAuditLogger;
  let logs: DrizzleAuditLogReader;
  const adminActor = { type: 'platform_admin' as const, id: 'user_platform_admin', label: 'Platform Admin' };
  const asAdmin = <T>(work: () => Promise<T>) => requestContext.run({ requestId: 'req-admin-0001', ip: '198.51.100.1', actor: adminActor }, work);

  before(() => {
    kit = createSeedKit(url!);
    db = kit.db;
    reader = new DrizzleAdminReader(db);
    audit = new DrizzleAuditLogger(db, db);
    logs = new DrizzleAuditLogReader(db);
  });
  after(() => kit.close());

  const suspend = () => new SuspendTenant(db, reader, audit);
  const unsuspend = () => new UnsuspendTenant(db, reader, audit);

  async function seed(name = `Admin Co ${randomUUID().slice(0, 8)}`) {
    const base = await kit.tenant(name);
    const { order } = await kit.paidOrder(base.tenant.id, base.store.id, { totalCents: 10_000 });
    return { ...base, order, name };
  }

  describe('RLS: the system scope is narrow, and everything else stays tenant-bound', () => {
    const TABLES = ['tenants', 'stores', 'memberships', 'orders', 'subscriptions', 'billing_fee_periods', 'refunds', 'store_domains', 'ai_jobs', 'audit_logs'];

    it('a tenant (or no scope) never sees another tenant, even through the tables the admin API reads', async () => {
      const a = await seed();
      const b = await seed();
      const scalar = async (scope: 'tenant' | 'system' | 'none', table: string) => {
        const idColumn = table === 'tenants' ? 'id' : 'tenant_id';
        const query = sql.raw(`select count(*)::int as n from ${table} where ${idColumn} = '${b.tenant.id}'`);
        if (scope === 'none') return Number((await kit.pool.query(`select count(*)::int as n from ${table} where ${idColumn} = '${b.tenant.id}'`)).rows[0].n);
        const run = scope === 'tenant' ? () => db.run(a.tenant.id, () => db.tx.execute(query)) : () => db.runAsSystem(() => db.tx.execute(query));
        return Number(((await run()).rows[0] as { n: number }).n);
      };
      for (const table of TABLES) {
        assert.equal(await scalar('tenant', table), 0, `${table}: tenant A sees tenant B`);
        assert.equal(await scalar('none', table), 0, `${table}: no scope sees a tenant`);
      }
      assert.equal(await scalar('system', 'tenants'), 1);
      assert.equal(await scalar('system', 'stores'), 1);
      assert.equal(await scalar('system', 'orders'), 1);
      assert.equal(await scalar('system', 'memberships'), 1);
    });

    it('only the system scope may change a tenant\'s suspension, and only those columns', async () => {
      const a = await seed();
      const b = await seed();
      const suspendSql = (id: string) => sql`update tenants set status = 'suspended', suspended_reason = 'x', suspended_at = now(), suspended_by = 'u' where id = ${id}::uuid`;
      await assert.rejects(db.run(a.tenant.id, () => db.tx.execute(suspendSql(a.tenant.id))), causedBy(/platform \(system scope\)/));
      assert.equal(((await db.run(a.tenant.id, () => db.tx.execute(suspendSql(b.tenant.id)))).rowCount ?? 0), 0, 'another tenant\'s row is not even visible to an update');
      await assert.rejects(db.runAsSystem(() => db.tx.execute(sql`update tenants set name = 'renamed' where id = ${a.tenant.id}::uuid`)), causedBy(/permission denied/));
      await assert.rejects(db.runAsSystem(() => db.tx.execute(sql`update tenants set status = 'suspended' where id = ${a.tenant.id}::uuid`)), causedBy(/tenants_suspension_consistent/), 'a reason and a date are required');
      await db.runAsSystem(() => db.tx.execute(suspendSql(a.tenant.id)));
      await assert.rejects(db.runAsSystem(() => db.tx.execute(sql`update tenants set status = 'banned' where id = ${a.tenant.id}::uuid`)), causedBy(/check constraint/));
      assert.equal(await reader.tenantStatus(a.tenant.id).catch(() => null), null, 'outside the system scope the admin reader cannot be used');
      assert.equal(await db.runAsSystem(() => reader.tenantStatus(a.tenant.id)), 'suspended');
      assert.equal(await db.runAsSystem(() => reader.tenantStatus(b.tenant.id)), 'active');
    });
  });

  describe('suspension, end to end through the real use cases and adapters', () => {
    it('closes the dashboard, the public side, the AI worker and the e-mails, audits both directions, and reverses cleanly', async () => {
      const ctx = await seed();
      const { tenant, store, user, order } = ctx;
      const access = new ResolveTenantAccess(db, new DrizzleMembershipRepository(db));
      const orders = kit.orders();
      const directory = new DrizzleStorefrontDirectory(db);
      const orderAccess = new OrderAccess(db, new DrizzleOrderAccessRepository(db));
      const { token } = await new CreateOrderShareLink(db, orders, new DrizzleOrderAccessRepository(db)).execute(tenant.id, order.id);
      await db.run(tenant.id, () => new DrizzleStoreDomainRepository(db).insert({
        id: randomUUID(), tenantId: tenant.id, storeId: store.id, hostname: `loja-${randomUUID().slice(0, 8)}.example.com`, status: 'active', provider: 'vercel', providerId: null,
        dnsInstructions: [], statusReason: null, verifiedAt: new Date(), createdAt: new Date(), updatedAt: new Date(),
      }));
      const hostname = (await db.run(tenant.id, () => new DrizzleStoreDomainRepository(db).listForStore(store.id)))[0]!.hostname;
      const { channel } = await new CreateChannel(db, new DrizzleChannelRepository(db), gateway, 'https://api.example.com').execute(tenant.id, { storeId: store.id, name: 'Vendas', integration: 'baileys' });
      const conversation = await db.run(tenant.id, () => new DrizzleConversationRepository(db).upsertForContact({ tenantId: tenant.id, channelId: channel.id, contactPhone: '5545900001111', contactName: null, now: new Date() }));
      await db.run(tenant.id, () => new DrizzleAiJobQueue(db, { debounceMs: 0, maxAttempts: 5 }).enqueue(tenant.id, conversation.id));
      const claim = async () => (await db.runAsSystem(() => new DrizzleAiJobRepository(db).claim('worker-test', 50, new Date(Date.now() + 1_000)))).filter((job) => job.tenantId === tenant.id);
      const locator = new StoreLocator(db, directory);
      const resolve = new ResolveStorefront(db, directory, 'platform.example.com');
      const notificationFor = () => db.run(tenant.id, () => new DrizzleShipmentNotificationReader(db).find(order.id));

      // Active: everything works
      assert.equal((await access.execute(user.id, tenant.id)).tenantStatus, 'active');
      assert.equal((await locator.locate(store.slug)).storeId, store.id);
      assert.ok(await resolve.execute({ host: hostname }));
      assert.equal((await orderAccess.resolve(token)).orderId, order.id);
      assert.ok(await notificationFor());

      // Suspended
      await assert.rejects(suspend().execute(tenant.id, 'user_platform_admin', { reason: '' }), ValidationError);
      await assert.rejects(suspend().execute(randomUUID(), 'user_platform_admin', { reason: 'unpaid' }), NotFoundError);
      assert.deepEqual(await asAdmin(() => suspend().execute(tenant.id, 'user_platform_admin', { reason: 'Chargeback abuse' })), { id: tenant.id, status: 'suspended' });
      await assert.rejects(suspend().execute(tenant.id, 'user_platform_admin', { reason: 'again' }), ConflictError);
      assert.equal((await access.execute(user.id, tenant.id)).tenantStatus, 'suspended');
      const { suspension } = await access.execute(user.id, tenant.id);
      assert.equal(suspension?.reason, 'Chargeback abuse');
      assert.ok(suspension?.suspendedAt instanceof Date);
      assert.equal(await resolve.execute({ host: hostname }), null, 'the custom domain does not resolve');
      assert.equal(await resolve.execute({ slug: store.slug }), null);
      await assert.rejects(orderAccess.resolve(token), NotFoundError, 'the order page is gone');
      assert.equal(await notificationFor(), null, 'no buyer e-mails');
      assert.deepEqual(await claim(), [], 'the AI worker does not pick up its jobs');
      const detail = await asAdmin(() => new GetAdminTenant(db, reader, logs, audit, CATALOG).execute(tenant.id));
      assert.equal(detail.tenant.status, 'suspended');
      assert.deepEqual([detail.tenant.suspendedReason, detail.tenant.suspendedBy], ['Chargeback abuse', 'user_platform_admin']);

      // Reinstated
      await assert.rejects(unsuspend().execute(randomUUID(), { reason: 'Not there' }), NotFoundError);
      await asAdmin(() => unsuspend().execute(tenant.id, { reason: 'Paid' }));
      await assert.rejects(unsuspend().execute(tenant.id, { reason: 'again' }), ConflictError);
      assert.equal((await access.execute(user.id, tenant.id)).tenantStatus, 'active');
      assert.equal((await locator.locate(store.slug)).storeId, store.id);
      assert.equal((await orderAccess.resolve(token)).orderId, order.id);
      assert.equal((await claim()).length, 1, 'the queued job runs again');
      const reinstated = await db.runAsSystem(() => reader.tenantDetail(tenant.id, PLANS));
      assert.equal(reinstated?.tenant.suspendedReason, null);

      // Audited, with the admin as the actor, in the tenant's own trail too
      const trail = await db.run(tenant.id, () => logs.list({}, { limit: 50, offset: 0 }));
      const suspended = trail.find((row) => row.action === 'tenant.suspended')!;
      assert.deepEqual([suspended.actorType, suspended.actorId, suspended.changes?.reason, suspended.requestId, suspended.changes?.status], ['platform_admin', 'user_platform_admin', { after: 'Chargeback abuse' }, 'req-admin-0001', { before: 'active', after: 'suspended' }]);
      assert.ok(trail.some((row) => row.action === 'tenant.unsuspended' && row.actorType === 'platform_admin'));
      assert.ok(trail.some((row) => row.action === 'admin.tenant.viewed' && row.actorType === 'platform_admin'));
    });
  });

  describe('back-office reads', () => {
    it('lists refunds by status (default pending, oldest first) with a total, and refuses an unknown status', async () => {
      const { tenant, order } = await seed();
      const old = new Date(Date.now() - 3_600_000);
      const insert = (status: string, key: string) =>
        db.run(tenant.id, () => db.tx.insert(schema.refunds).values({
          id: randomUUID(), tenantId: tenant.id, orderId: order.id, amountCents: 100, reason: 'other', status, source: 'gateway', idempotencyKey: key, createdAt: old, updatedAt: old,
        }));
      await insert('pending', `pending-key-${randomUUID()}`);
      await insert('succeeded', `done-key-${randomUUID()}`);
      const list = new ListAdminRefunds(db, reader);
      const pending = await list.execute({ limit: '200' });
      assert.ok(pending.total >= 1);
      assert.ok(pending.items.every((row) => row.status === 'pending'));
      assert.ok(pending.items.some((row) => row.tenantId === tenant.id && row.resolvable));
      const succeeded = await list.execute({ status: 'succeeded', limit: '200' });
      assert.ok(succeeded.items.some((row) => row.tenantId === tenant.id));
      await assert.rejects(list.execute({ status: 'queued' }), ValidationError);
    });

    it('shows one tenant\'s numbers exactly: plan and usage, GMV net of refunds, jobs, domains, last activity', async () => {
      const ctx = await seed();
      const { tenant, store, order } = ctx;
      const o2 = (await kit.paidOrder(tenant.id, store.id, { totalCents: 20_000 })).order;
      const o3 = (await kit.paidOrder(tenant.id, store.id, { totalCents: 5_000 })).order;
      await kit.paidOrder(tenant.id, store.id, { totalCents: 99_000 }).then(({ order: cancelled }) => db.run(tenant.id, () => db.tx.update(schema.orders).set({ status: 'cancelled' }).where(eq(schema.orders.id, cancelled.id))));
      await db.run(tenant.id, async () => {
        await db.tx.update(schema.orders).set({ refundedCents: 2_500 }).where(eq(schema.orders.id, order.id));
        await db.tx.update(schema.orders).set({ refundedCents: 5_000 }).where(eq(schema.orders.id, o3.id));
      });
      await db.run(tenant.id, () => new DrizzleSubscriptionRepository(db).insertIfAbsent({
        id: randomUUID(), tenantId: tenant.id, stripeCustomerId: `cus_${randomUUID().slice(0, 8)}`,         stripeSubscriptionId: `sub_${randomUUID().slice(0, 12)}`, planKey: 'pro', stripePriceId: 'price_pro', status: 'active', currency: 'brl',
        startedAt: new Date(), currentPeriodStart: new Date(), currentPeriodEnd: new Date(Date.now() + 86_400_000), cancelAtPeriodEnd: true, finalSettledAt: null, createdAt: new Date(), updatedAt: new Date(),
      }));
      await db.run(tenant.id, () => new DrizzleStoreDomainRepository(db).insert({
        id: randomUUID(), tenantId: tenant.id, storeId: store.id, hostname: `pend-${randomUUID().slice(0, 8)}.example.com`, status: 'pending', provider: 'vercel', providerId: null,
        dnsInstructions: [], statusReason: 'CNAME missing', verifiedAt: null, createdAt: new Date(), updatedAt: new Date(),
      }));
      void o2;

      const detail = (await asAdmin(() => new GetAdminTenant(db, reader, logs, audit, CATALOG).execute(tenant.id)));
      assert.deepEqual([detail.plan.key, detail.subscription?.status, detail.subscription?.cancelAtPeriodEnd], ['pro', 'active', true]);
      assert.deepEqual(detail.usage, {
        stores: { used: 1, limit: 5 },
        members: { used: 1, limit: 10 },
        channels: { used: 0, limit: null },
        agents: { used: 0, limit: null },
        aiReplies: { used: 0, limit: null },
        designRuns: { used: 0, limit: null },
      });
      const thisMonth = detail.gmvByMonth.at(-1)!;
      assert.equal(detail.gmvByMonth.length, 6);
      assert.deepEqual([thisMonth.gmvCents, thisMonth.orders], [27_500, 2], '10000-2500 + 20000; the fully refunded and the cancelled orders are out');
      assert.ok(detail.gmvByMonth.slice(0, 5).every((month) => month.gmvCents === 0));
      assert.equal(detail.stores[0]!.domains[0]!.status, 'pending');
      assert.equal(detail.members.length, 1);
      assert.ok(detail.lastActivityAt);

      const row = (await new ListAdminTenants(db, reader, CATALOG).execute({ q: ctx.name })).items[0]!;
      assert.deepEqual([row.planKey, row.subscriptionStatus, row.stores, row.members, row.status], ['pro', 'active', 1, 1, 'active']);
      assert.equal((await new ListAdminTenants(db, reader, CATALOG).execute({ q: ctx.name, plan: 'free' })).total, 0);
      assert.equal((await new ListAdminTenants(db, reader, CATALOG).execute({ q: ctx.name, plan: 'pro', status: 'active' })).total, 1);
      assert.equal((await new ListAdminTenants(db, reader, CATALOG).execute({ q: ctx.name, status: 'suspended' })).total, 0);
      assert.equal((await new ListAdminTenants(db, reader, CATALOG).execute({ q: tenant.id })).total, 1, 'by id');
      await assert.rejects(new ListAdminTenants(db, reader, CATALOG).execute({ plan: 'platinum' }), ValidationError);
      await assert.rejects(new ListAdminTenants(db, reader, CATALOG).execute({ status: 'gone' }), ValidationError);
      await assert.rejects(new GetAdminTenant(db, reader, logs, audit, CATALOG).execute(randomUUID()), NotFoundError);
    });

    it('overview: MRR, GMV, orders, dead jobs, domains and overdue fees move by what was seeded', async () => {
      const overview = () => new GetAdminOverview(db, reader, CATALOG).execute();
      const before = await overview();
      const ctx = await seed();
      const { tenant, store } = ctx;
      await kit.paidOrder(tenant.id, store.id, { totalCents: 30_000 });
      await db.run(tenant.id, () => new DrizzleSubscriptionRepository(db).insertIfAbsent({
        id: randomUUID(), tenantId: tenant.id, stripeCustomerId: `cus_${randomUUID().slice(0, 8)}`,         stripeSubscriptionId: `sub_${randomUUID().slice(0, 12)}`, planKey: 'pro', stripePriceId: 'price_pro', status: 'active', currency: 'brl',
        startedAt: new Date(), currentPeriodStart: new Date(), currentPeriodEnd: new Date(Date.now() + 86_400_000), cancelAtPeriodEnd: false, finalSettledAt: null, createdAt: new Date(), updatedAt: new Date(),
      }));
      const longAgo = new Date(Date.now() - 40 * 86_400_000);
      await db.run(tenant.id, () => new DrizzleFeePeriodRepository(db).insert({
        id: randomUUID(), tenantId: tenant.id, stripeInvoiceId: `in_${randomUUID()}`, kind: 'renewal', periodStart: new Date(longAgo.getTime() - 30 * 86_400_000), periodEnd: longAgo,
        revenueCents: 100_000, feeBps: 100, feeCents: 1_000, currency: 'brl', status: 'invoiced', stripeInvoiceItemId: null, createdAt: new Date(), updatedAt: new Date(),
      }));
      const channel = await new CreateChannel(db, new DrizzleChannelRepository(db), gateway, 'https://api.example.com').execute(tenant.id, { storeId: store.id, name: 'Vendas', integration: 'baileys' });
      const conversation = await db.run(tenant.id, () => new DrizzleConversationRepository(db).upsertForContact({ tenantId: tenant.id, channelId: channel.channel.id, contactPhone: '5545900002222', contactName: null, now: new Date() }));
      await db.run(tenant.id, () => db.tx.insert(schema.aiJobs).values({ tenantId: tenant.id, conversationId: conversation.id, status: 'dead', attempts: 5, lastError: 'LLM down' }));
      await db.run(tenant.id, () => new DrizzleStoreDomainRepository(db).insert({
        id: randomUUID(), tenantId: tenant.id, storeId: store.id, hostname: `bad-${randomUUID().slice(0, 8)}.example.com`, status: 'failed', provider: 'vercel', providerId: null,
        dnsInstructions: [], statusReason: 'x', verifiedAt: null, createdAt: new Date(), updatedAt: new Date(),
      }));

      const after = await overview();
      assert.ok(after.mrrCents - before.mrrCents >= 9_900, 'one more active pro subscription');
      assert.equal((after.mrrCents - before.mrrCents) % 9_900, 0, 'MRR moves in whole plan prices');
      assert.ok(after.gmv30dCents - before.gmv30dCents >= 40_000);
      assert.ok(after.orders.last24h - before.orders.last24h >= 2 && after.orders.last7d >= after.orders.last24h);
      assert.ok(after.aiJobs.dead - before.aiJobs.dead >= 1);
      assert.ok(after.domains.failed - before.domains.failed >= 1);
      assert.ok(after.feePeriodsOverdue - before.feePeriodsOverdue >= 1);
      assert.ok(after.feesInvoiced30dCents - before.feesInvoiced30dCents >= 1_000);
      assert.ok(after.tenants.total - before.tenants.total >= 1);
      assert.equal(after.tenants.total, after.tenants.byStatus.active + after.tenants.byStatus.suspended);
      assert.equal(after.tenants.byPlan.reduce((sum, plan) => sum + plan.count, 0), after.tenants.total, 'every tenant is on exactly one plan');

      // The lists behind the numbers
      const dead = await new ListAdminAiJobs(db, reader).execute({ status: 'dead', limit: '200' });
      const job = dead.items.find((candidate) => candidate.tenantId === tenant.id)!;
      assert.equal(job.lastError, 'LLM down');
      assert.ok((await new ListAdminDomains(db, reader).execute({})).items.some((domain) => domain.tenantId === tenant.id && domain.status === 'failed'));
      assert.ok((await new ListAdminFeePeriods(db, reader).execute({ status: 'overdue', limit: '200' })).items.some((period) => period.tenantId === tenant.id));
      await assert.rejects(new ListAdminAiJobs(db, reader).execute({ status: 'queued' }), ValidationError);

      // Retry: back to queued with a fresh budget, audited; a second retry has nothing left to retry
      const retried = await asAdmin(() => new RetryAdminAiJob(db, reader, audit).execute(job.id));
      assert.deepEqual([retried.status, retried.attempts, retried.lastError], ['queued', 0, null]);
      await assert.rejects(new RetryAdminAiJob(db, reader, audit).execute(job.id), NotFoundError);
      const trail = await db.run(tenant.id, () => logs.list({ actionPrefix: 'admin.ai_job' }, { limit: 5, offset: 0 }));
      assert.equal(trail[0]?.actorType, 'platform_admin');
    });

    it('channels and AI usage: tenant-only tables are read in each tenant\'s own scope', async () => {
      const { tenant, store, name } = await seed();
      const insights = new DrizzleAdminInsightsReader(db);
      const created = await new CreateChannel(db, new DrizzleChannelRepository(db), gateway, 'https://api.example.com').execute(tenant.id, { storeId: store.id, name: 'Vendas', integration: 'baileys' });
      const channelId = created.channel.id;
      const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000);
      await db.run(tenant.id, async () => {
        const [agent] = await db.tx.insert(schema.agents).values({ tenantId: tenant.id, name: 'Ana' }).returning();
        await db.tx.update(schema.channels).set({ agentId: agent!.id, status: 'connected' }).where(eq(schema.channels.id, channelId));
        const conversations = new DrizzleConversationRepository(db);
        const waiting = await conversations.upsertForContact({ tenantId: tenant.id, channelId, contactPhone: '5545900003333', contactName: null, now: new Date() });
        const human = await conversations.upsertForContact({ tenantId: tenant.id, channelId, contactPhone: '5545900004444', contactName: null, now: new Date() });
        await db.tx.update(schema.conversations).set({ status: 'human' }).where(eq(schema.conversations.id, human.id));
        await db.tx.insert(schema.messages).values([
          { tenantId: tenant.id, conversationId: waiting.id, direction: 'in', sender: 'contact', body: 'oi', createdAt: ago(60) },
          { tenantId: tenant.id, conversationId: waiting.id, direction: 'out', sender: 'agent', body: 'olá', createdAt: ago(59) },
          { tenantId: tenant.id, conversationId: waiting.id, direction: 'in', sender: 'contact', body: 'e aí?', createdAt: ago(30) },
        ]);
        await db.tx.insert(schema.designRuns).values({ tenantId: tenant.id, storeId: store.id });
      });

      const channels = await new ListAdminChannels(db, insights).execute({ q: name });
      assert.equal(channels.total, 1);
      const row = channels.items[0]!;
      assert.deepEqual([row.tenant.id, row.store.id, row.agent?.name, row.humanConversations, row.unansweredConversations, row.attentionReasons], [tenant.id, store.id, 'Ana', 1, 1, ['agent_not_answering']]);
      assert.ok(Math.abs(row.lastInboundAt!.getTime() - ago(30).getTime()) < 60_000);
      assert.ok(row.lastOutboundAt && row.lastInboundAt && row.lastOutboundAt < row.lastInboundAt);
      assert.equal(JSON.stringify(row).includes('5545900003333'), false, 'contact numbers never leave');
      assert.equal((await new ListAdminChannels(db, insights).execute({ q: name, status: 'disconnected' })).total, 0);

      const usage = await new GetAdminAiUsage(db, insights, CATALOG).execute({ limit: '200' });
      const mine = usage.items.find((item) => item.tenant.id === tenant.id);
      assert.ok(mine || usage.total > 200);
      if (mine) assert.deepEqual([mine.aiReplies.used, mine.designRuns.used, mine.estimatedCostCents], [1, 1, 32]);
      assert.ok(usage.totals.aiReplies >= 1 && usage.totals.designRuns >= 1);

      const detail = await asAdmin(() => new GetAdminTenant(db, reader, logs, audit, CATALOG).execute(tenant.id));
      assert.deepEqual([detail.usage.agents.used, detail.usage.aiReplies.used, detail.usage.designRuns.used], [1, 1, 1], 'the tenant detail counts tenant-only tables in the tenant scope');
    });
  });

  describe('plan grants', () => {
    // plan_grants.plan_key references billing_plans.key: the granted plan must exist in the database too
    const key = `grant-${randomUUID().slice(0, 8)}`;
    const catalog = testCatalog([...PLANS, planFixture(key, { name: 'Parceria', limits: { stores: 10, members: 10 } })]).catalog;
    const grants = () => new DrizzlePlanGrantRepository(db);
    const grant = (tenantId: string): PlanGrant => ({
      id: randomUUID(), tenantId, planKey: key, reason: 'Parceria', grantedBy: 'user_platform_admin', startsAt: new Date(), expiresAt: null, revokedAt: null, revokedBy: null, createdAt: new Date(),
    });

    before(async () => {
      await db.runAsSystem(() => db.tx.insert(schema.billingPlans).values({ key, name: 'Parceria', limits: { ...NO_LIMITS, stores: 10, members: 10 } }));
    });

    it('only the system scope writes grants, a tenant reads only its own, and a tenant has one open grant at most', async () => {
      const a = await seed();
      const b = await seed();
      await assert.rejects(db.run(a.tenant.id, () => grants().insert(grant(a.tenant.id))), 'a tenant cannot grant itself a plan');

      const granted = await asAdmin(() => new GrantPlan(db, reader, grants(), catalog, audit).execute(a.tenant.id, 'user_platform_admin', { planKey: key, reason: 'Parceria' }));
      assert.equal((await db.run(a.tenant.id, () => grants().findOpen(a.tenant.id)))?.id, granted.id);
      assert.equal(await db.run(b.tenant.id, () => grants().findOpen(a.tenant.id)), null, 'RLS hides other tenants\' grants');
      assert.equal(await db.run(a.tenant.id, () => grants().close(granted.id, new Date(), 'user_x')), false, 'a tenant cannot revoke it either');
      await assert.rejects(db.runAsSystem(() => grants().insert(grant(a.tenant.id))), ConflictError);
      await assert.rejects(db.runAsSystem(() => db.tx.delete(schema.planGrants).where(eq(schema.planGrants.id, granted.id))), 'grants are never deleted');
    });

    it('decides the plan for the limits, the tenant list and the detail until revoked', async () => {
      const ctx = await seed();
      const { tenant } = ctx;
      const entitlements = new PlanEntitlements(db, new DrizzleSubscriptionRepository(db), new DrizzleUsageRepository(db), catalog, grants());
      await assert.rejects(entitlements.assertCanAddStore(tenant.id), PlanLimitError, 'Free allows 1 store');

      const expiresAt = new Date(Date.now() + 30 * 86_400_000);
      await asAdmin(() => new GrantPlan(db, reader, grants(), catalog, audit).execute(tenant.id, 'user_platform_admin', { planKey: key, reason: 'Casa del Raro', expiresAt: expiresAt.toISOString() }));
      await entitlements.assertCanAddStore(tenant.id);

      const row = (await new ListAdminTenants(db, reader, catalog).execute({ q: ctx.name })).items[0]!;
      assert.deepEqual([row.planKey, row.planSource, row.grantExpiresAt?.toISOString()], [key, 'grant', expiresAt.toISOString()]);
      assert.equal((await new ListAdminTenants(db, reader, catalog).execute({ q: ctx.name, plan: key })).total, 1);
      const detail = await asAdmin(() => new GetAdminTenant(db, reader, logs, audit, catalog).execute(tenant.id));
      assert.deepEqual([detail.plan.key, detail.plan.source, detail.planGrant?.reason, detail.usage.stores.limit], [key, 'grant', 'Casa del Raro', 10]);

      await asAdmin(() => new RevokePlanGrant(db, reader, grants(), catalog, audit).execute(tenant.id, 'user_platform_admin'));
      await assert.rejects(entitlements.assertCanAddStore(tenant.id), PlanLimitError);
      const reverted = (await new ListAdminTenants(db, reader, catalog).execute({ q: ctx.name })).items[0]!;
      assert.deepEqual([reverted.planKey, reverted.planSource, reverted.grantExpiresAt], ['free', 'default', null]);
      const history = await new GetTenantPlanGrants(db, reader, grants(), catalog).execute(tenant.id);
      assert.deepEqual([history.active, history.history.map((item) => item.status)], [null, ['revoked']]);
      const trail = await db.run(tenant.id, () => logs.list({ actionPrefix: 'admin.billing.plan_grant' }, { limit: 5, offset: 0 }));
      assert.deepEqual(trail.map((entry) => `${entry.action} by ${entry.actorType}`).sort(), ['admin.billing.plan_grant_revoked by platform_admin', 'admin.billing.plan_granted by platform_admin']);
    });
  });

  describe('announcements', () => {
    it('resolves owners per company (suspended excluded unless asked), sends each address once and stays invisible to tenants', async () => {
      const repository = new DrizzleAnnouncementRepository(db);
      const a = await seed();
      const b = await seed();
      await asAdmin(() => suspend().execute(b.tenant.id, 'user_platform_admin', { reason: 'Inadimplência' }));
      const created = await asAdmin(() => new CreateAnnouncement(db, repository, CATALOG, audit).execute({ subject: 'Manutenção', body: 'Domingo, 2h.', audience: 'tenants', tenantIds: [a.tenant.id, b.tenant.id] }, 'user_platform_admin'));
      const id = created.announcement.id;
      const get = new GetAnnouncement(db, repository, CATALOG);
      assert.deepEqual((await get.execute(id)).audienceSize, { companies: 1, emails: 1 });
      await asAdmin(() => new UpdateAnnouncement(db, repository, CATALOG, audit).execute(id, { includeSuspended: true }));
      assert.deepEqual((await get.execute(id)).audienceSize, { companies: 2, emails: 2 });

      // Platform-level rows: no tenant scope (and no scope at all) sees them, and nothing can delete them
      const count = (table: string) => sql.raw(`select count(*)::int as n from ${table}`);
      assert.equal(Number(((await db.run(a.tenant.id, () => db.tx.execute(count('announcements')))).rows[0] as { n: number }).n), 0);
      await assert.rejects(db.runAsSystem(() => db.tx.execute(sql`delete from announcements where id = ${id}::uuid`)), causedBy(/permission denied/));

      const send = new SendAnnouncement(db, repository, CATALOG, audit);
      await assert.rejects(asAdmin(() => send.execute(id, 'user_platform_admin', { expectedRecipients: 5 })), ConflictError);
      assert.equal((await asAdmin(() => send.execute(id, 'user_platform_admin', { expectedRecipients: 2 }))).announcement.status, 'sending');
      assert.equal((await asAdmin(() => send.execute(id, 'user_platform_admin', { expectedRecipients: 2 }))).replayed, true);

      const sent: string[] = [];
      const sender = { send: async (message: { to: string | string[] }) => (sent.push(String(message.to)), { success: true, provider: 'fake' }) };
      const dispatcher = new AnnouncementDispatcher({ runner: db, repository, sender, log: () => undefined, batchSize: 1, batchPauseMs: 0, claimMs: 60_000, pollMs: 0, retryDelayMs: 1_000 });
      await dispatcher.runOnce();
      await dispatcher.runOnce();
      assert.deepEqual(sent.sort(), [a.user.email, b.user.email].map((email) => email!.toLowerCase()).sort());
      const detail = await get.execute(id);
      assert.deepEqual([detail.status, detail.counts, detail.failures], ['sent', { recipients: 2, sent: 2, failed: 0, pending: 0 }, []]);
      await assert.rejects(db.runAsSystem(() => db.tx.execute(sql`insert into announcement_deliveries (announcement_id, tenant_id, email) values (${id}::uuid, ${a.tenant.id}::uuid, ${a.user.email!.toLowerCase()})`)), causedBy(/announcement_deliveries_once/));
    });
  });

  describe('tenant deletion, end to end against the database', () => {
    const deletions = () => new DrizzleTenantDeletionRepository(db);
    const deletionUseCases = (removed: string[]) => {
      const run = new RunTenantDeletion({
        runner: db,
        deletions: deletions(),
        billing: { closeForDeletion: async () => 'none' },
        whatsapp: { deleteInstance: async (name) => void removed.push(`whatsapp:${name}`) },
        domains: { remove: async (domain) => (removed.push(`domain:${domain.hostname}`), 'removed' as const) },
        storage: { deleteTenantObjects: async () => (removed.push('storage'), 0) },
        audit,
      });
      const scheduled: (() => Promise<unknown>)[] = [];
      const request = new RequestTenantDeletion(db, deletions(), run, { audit, schedule: (work) => scheduled.push(work) });
      return { request, drain: async () => { for (const work of scheduled.splice(0)) await work(); } };
    };
    const countIn = async (tenantId: string, table: string) => {
      const column = table === 'tenants' ? 'id' : 'tenant_id';
      const { rows } = await db.run(tenantId, () => db.tx.execute(sql.raw(`select count(*)::int as n from ${table} where ${column} = '${tenantId}'`)));
      return Number((rows[0] as { n: number }).n);
    };

    it('deletes every row, secret and audit entry of the tenant (and only of that tenant), keeping the platform record and the users', async () => {
      const victim = await seed();
      const bystander = await seed();
      const { tenant, store, user } = victim;
      await kit.shipment(tenant.id, victim.order);
      const { channel } = await new CreateChannel(db, new DrizzleChannelRepository(db), gateway, 'https://api.example.com').execute(tenant.id, { storeId: store.id, name: 'Vendas', integration: 'baileys' });
      const conversation = await db.run(tenant.id, () => new DrizzleConversationRepository(db).upsertForContact({ tenantId: tenant.id, channelId: channel.id, contactPhone: '5545900003333', contactName: 'Comprador', now: new Date() }));
      await db.run(tenant.id, () => new DrizzleAiJobQueue(db, { debounceMs: 0, maxAttempts: 5 }).enqueue(tenant.id, conversation.id));
      const hostname = `del-${randomUUID().slice(0, 8)}.example.com`;
      await db.run(tenant.id, () => new DrizzleStoreDomainRepository(db).insert({
        id: randomUUID(), tenantId: tenant.id, storeId: store.id, hostname, status: 'active', provider: 'vercel', providerId: hostname,
        dnsInstructions: [], statusReason: null, verifiedAt: new Date(), createdAt: new Date(), updatedAt: new Date(),
      }));
      await db.run(tenant.id, () => new DrizzleSubscriptionRepository(db).insertIfAbsent({
        id: randomUUID(), tenantId: tenant.id, stripeCustomerId: `cus_${randomUUID().slice(0, 8)}`, stripeSubscriptionId: null, planKey: null, stripePriceId: null, status: 'none',
        currency: null, startedAt: null, currentPeriodStart: null, currentPeriodEnd: null, cancelAtPeriodEnd: false, finalSettledAt: null, createdAt: new Date(), updatedAt: new Date(),
      }));
      await db.run(tenant.id, () => db.tx.execute(sql`insert into payment_credentials (tenant_id, store_id, provider, secret_ciphertext, webhook_username, webhook_password_hash) values (${tenant.id}::uuid, ${store.id}::uuid, 'pagarme', 'sealed', 'hook', 'hash')`));
      const removed: string[] = [];
      const { request, drain } = deletionUseCases(removed);

      // The seed kit creates tenants without an audit logger, so write the creation entry the trail would have
      await db.run(tenant.id, () => audit.record({ tenantId: tenant.id, action: AUDIT_ACTIONS.tenantCreated, entityType: 'tenant', entityId: tenant.id, summary: 'Tenant created' }));

      // Preconditions: suspended first, exact name
      await assert.rejects(asAdmin(() => request.execute(tenant.id, adminActor.id, { confirmName: victim.name })), /suspend the tenant/);
      await asAdmin(() => suspend().execute(tenant.id, adminActor.id, { reason: 'Pedido de exclusão (LGPD)' }));
      await assert.rejects(asAdmin(() => request.execute(tenant.id, adminActor.id, { confirmName: 'outro nome' })), /does not match/);

      const started = await asAdmin(() => request.execute(tenant.id, adminActor.id, { confirmName: victim.name }));
      assert.equal(started.status, 'running');
      await drain();

      const done = await new GetTenantDeletion(db, deletions()).execute(tenant.id);
      assert.equal(done.status, 'completed');
      assert.deepEqual(removed, [`whatsapp:${channel.instanceName}`, `domain:${hostname}`, 'storage']);
      assert.ok(Number(done.report.rows) > 10);
      assert.ok(Number(done.report.auditEntries) >= 2, 'the tenant trail (creation, suspension...) is purged');
      assert.equal(done.report.secrets, 1);

      for (const table of [...TENANT_TABLES_IN_DELETE_ORDER, 'audit_logs', 'tenants']) {
        assert.equal(await countIn(tenant.id, table), 0, `${table} still has rows of the deleted tenant`);
      }
      assert.equal(await countIn(bystander.tenant.id, 'tenants'), 1);
      assert.equal(await countIn(bystander.tenant.id, 'orders'), 1, 'another tenant is untouched');

      // Kept: the user (may belong to other companies; only the membership went) and the platform-level record
      const [owner] = await db.runAsSystem(() => db.tx.select().from(schema.users).where(eq(schema.users.id, user.id)));
      assert.ok(owner);
      const platform = await db.runAsSystem(() => logs.list({ entityId: tenant.id }, { limit: 10, offset: 0 }));
      assert.deepEqual(platform.map((entry) => [entry.tenantId, entry.action]).sort(), [[null, 'admin.tenant.deleted'], [null, 'admin.tenant.deletion_requested']]);
      assert.equal(platform.find((entry) => entry.action === 'admin.tenant.deletion_requested')!.actorType, 'platform_admin');
      await assert.rejects(asAdmin(() => request.execute(tenant.id, adminActor.id, { confirmName: victim.name })), ConflictError);
    });

    it('refuses to delete a tenant or purge its audit log outside a running deletion, and keeps the record out of the runtime role\'s reach', async () => {
      const a = await seed();
      const b = await seed();
      await assert.rejects(db.run(a.tenant.id, () => db.tx.execute(sql`delete from tenants where id = ${a.tenant.id}::uuid`)), causedBy(/platform deletion/));
      await assert.rejects(db.run(a.tenant.id, () => db.tx.execute(sql`select purge_tenant_audit_logs(${a.tenant.id}::uuid)`)), causedBy(/while its deletion is running/));
      await assert.rejects(db.run(a.tenant.id, () => db.tx.execute(sql`select purge_tenant_audit_logs(${b.tenant.id}::uuid)`)), causedBy(/from that tenant's scope/));
      await assert.rejects(db.runAsSystem(() => db.tx.execute(sql`select purge_tenant_audit_logs(${a.tenant.id}::uuid)`)), causedBy(/from that tenant's scope/));
      await assert.rejects(
        db.run(a.tenant.id, () => db.tx.execute(sql`insert into tenant_deletions (tenant_id, tenant_name, requested_by) values (${a.tenant.id}::uuid, 'x', 'y')`)),
        causedBy(/row-level security/),
      );
      await db.runAsSystem(() => db.tx.execute(sql`insert into tenant_deletions (tenant_id, tenant_name, requested_by, status, completed_at) values (${b.tenant.id}::uuid, 'x', 'y', 'completed', now())`));
      await assert.rejects(db.runAsSystem(() => db.tx.execute(sql`delete from tenant_deletions where tenant_id = ${b.tenant.id}::uuid`)), causedBy(/permission denied/));
      assert.equal(await countIn(a.tenant.id, 'tenant_deletions'), 0, 'a tenant sees no other tenant\'s deletion');
      // A deletion that is not running does not open the purge either (b is active, its record says completed)
      await assert.rejects(db.run(b.tenant.id, () => db.tx.execute(sql`select purge_tenant_audit_logs(${b.tenant.id}::uuid)`)), causedBy(/while its deletion is running/));
    });

    it('a tenant whose deletion started cannot be reinstated', async () => {
      const ctx = await seed();
      await asAdmin(() => suspend().execute(ctx.tenant.id, adminActor.id, { reason: 'Pedido de exclusão' }));
      await asAdmin(() => deletionUseCases([]).request.execute(ctx.tenant.id, adminActor.id, { confirmName: ctx.name }));
      await assert.rejects(asAdmin(() => new UnsuspendTenant(db, reader, audit, deletions()).execute(ctx.tenant.id, { reason: 'voltar atrás' })), /being deleted/);
          });
        });

        describe('global search', () => {
    it('global search: finds the owner by slug (current or former), store name, domain, allowed origin, member e-mail and ids', async () => {
      const ctx = await seed();
      const other = await seed();
      const { tenant, store, order, user } = ctx;
      const tag = randomUUID().slice(0, 8);
      const former = `antiga-${tag}`;
      const hostname = `loja-${tag}.example.com`;
      await db.run(tenant.id, async () => {
        await db.tx.insert(schema.storeSlugs).values({ slug: former, tenantId: tenant.id, storeId: store.id, isCurrent: false });
        await db.tx.update(schema.stores).set({ allowedOrigins: [`https://vitrine-${tag}.vercel.app`] }).where(eq(schema.stores.id, store.id));
      });
      await db.run(tenant.id, () => new DrizzleStoreDomainRepository(db).insert({
        id: randomUUID(), tenantId: tenant.id, storeId: store.id, hostname, status: 'active', provider: 'vercel', providerId: null,
        dnsInstructions: [], statusReason: null, verifiedAt: new Date(), createdAt: new Date(), updatedAt: new Date(),
      }));
      const search = new SearchAdmin(db, new DrizzleAdminSearchReader(db));
      const first = async (q: string) => (await search.execute({ q })).results[0]!;

      const bySlug = await first(store.slug.toUpperCase());
      assert.deepEqual([bySlug.kind, bySlug.tenant.id, bySlug.store?.slug, bySlug.matched], ['store', tenant.id, store.slug, { field: 'store_slug', value: store.slug, exact: true }]);
      assert.deepEqual([(await first(former)).matched.field, (await first(former)).tenant.id], ['store_former_slug', tenant.id]);
      const byOrigin = await first(`https://vitrine-${tag}.vercel.app/produtos`);
      assert.deepEqual([byOrigin.kind, byOrigin.matched.field, byOrigin.matched.exact, byOrigin.tenant.id], ['domain', 'allowed_origin', true, tenant.id]);
      assert.deepEqual([(await first(hostname)).matched.field, (await first(hostname)).detail], ['domain_hostname', 'active']);
      const byEmail = await first(user.email!);
      assert.deepEqual([byEmail.kind, byEmail.detail, byEmail.tenant.id, byEmail.matched.exact], ['member', 'owner', tenant.id, true]);
      assert.deepEqual([(await first(order.id)).kind, (await first(order.id)).store?.id], ['order', store.id]);
      assert.deepEqual([(await first(tenant.id)).kind, (await first(ctx.name)).kind], ['tenant', 'tenant']);
      const partial = await search.execute({ q: tag });
      assert.ok(partial.results.every((result) => result.tenant.id === tenant.id), 'another tenant never matches');
      assert.ok(!partial.results.some((result) => result.tenant.id === other.tenant.id));
      assert.equal((await search.execute({ q: `nada-${randomUUID()}` })).results.length, 0);
      await assert.rejects(search.execute({ q: 'x' }), ValidationError);
    });
  });
});
