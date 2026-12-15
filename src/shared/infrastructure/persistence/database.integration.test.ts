import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { drizzle } from 'drizzle-orm/node-postgres';
import { eq, inArray, sql } from 'drizzle-orm';
import { Pool } from 'pg';
import { CreateProduct, GetCatalogFacets, GetProduct, ListProducts, UpdateProduct } from '../../../modules/catalog/application/use-cases';
import { DrizzleProductRepository } from '../../../modules/catalog/infrastructure/drizzle-product.repository';
import { CreateCustomer, GetCustomer, ListCustomers, UpdateCustomer } from '../../../modules/customers/application/use-cases';
import { DrizzleCustomerRepository } from '../../../modules/customers/infrastructure/drizzle-customer.repository';
import { DrizzleCustomerPrivacyRepository } from '../../../modules/customers/infrastructure/drizzle-customer-privacy.repository';
import { EraseCustomerData, ExportCustomerData } from '../../../modules/customers/application/privacy-use-cases';
import { ResolvePublicCors } from '../../../modules/domains/application/cors-use-cases';
import { DrizzleSummaryReader } from '../../../modules/dashboard/infrastructure/drizzle-summary.reader';
import { GetPublicStore } from '../../../modules/storefront/application/use-cases';
import { CreateThemePreview, GetStoreTheme, GetThemePreview, SaveStoreTheme } from '../../../modules/design/application/use-cases';
import { DrizzleThemeRepository } from '../../../modules/design/infrastructure/drizzle-theme.repository';
import {
  AddShipment,
  CancelOrder,
  CreateOrder,
  GetOrder,
  ListOrders,
  MarkOrderPaid,
  UpdateOrder,
  UpdateShipment,
} from '../../../modules/orders/application/use-cases';
import { DrizzleOrderRepository, DrizzleOrderingCatalog } from '../../../modules/orders/infrastructure/drizzle-order.repository';
import { DrizzleShipmentEventRepository } from '../../../modules/orders/infrastructure/drizzle-shipment-events';
import { CarrierRegistry } from '../../../modules/orders/application/carrier-gateway';
import { GetGatewayCredentialStatus, SaveGatewayCredentials, secretPurpose } from '../../../modules/payments/application/use-cases';
import {
  CreatePaymentLink,
  HandlePagarmeWebhook,
  ListOrderPayments,
} from '../../../modules/payments/application/payment-use-cases';
import type { PaymentGateway, PaymentLinkRequest } from '../../../modules/payments/application/ports';
import type { ProviderCharge, ProviderOrder } from '../../../modules/payments/domain/payment';
import { RefundReconciler } from '../../../modules/payments/application/refund-use-cases';
import { DrizzleRefundRepository } from '../../../modules/payments/infrastructure/drizzle-refund.repository';
import {
  DrizzleGatewayCredentialRepository,
  DrizzlePaymentRepository,
  DrizzleWebhookEventRepository,
} from '../../../modules/payments/infrastructure/drizzle-gateway-credential.repository';
import { CreateStore, GetStore, ListStores, UpdateStore } from '../../../modules/tenancy/application/use-cases';
import {
  AddStoreDomain,
  ListStoreDomains,
  RemoveStoreDomain,
  ResolveStorefront,
  VerifyStoreDomain,
} from '../../../modules/domains/application/use-cases';
import {
  DrizzleStoreDomainRepository,
  DrizzleStorefrontDirectory,
} from '../../../modules/domains/infrastructure/drizzle-domain.repositories';
import { FakeVercel } from '../../../modules/domains/infrastructure/testing/fake-vercel';
import { VercelDomainProvisioner } from '../../../modules/domains/infrastructure/vercel-domain.provisioner';
import {
  CreateOrderShareLink,
  CreatePublicPaymentLink,
  GetPublicOrder,
  GetPublicFacets,
  GetPublicProduct,
  ListPublicProducts,
  ListStoreProducts,
  OrderAccess,
  PublishStoreProduct,
  QuoteCart,
  StoreLocator,
  StorefrontCheckout,
  UnpublishStoreProduct,
} from '../../../modules/storefront/application/use-cases';
import {
  DrizzleOrderAccessRepository,
  DrizzleStoreCatalogRepository,
} from '../../../modules/storefront/infrastructure/drizzle-storefront.repositories';
import { AgentToolbox, HANDOFF_REPLY, MEDIA_REPLY, RunAgentTurn } from '../../../modules/assistant/application/agent-runtime';
import { HandleEvolutionWebhook } from '../../../modules/assistant/application/inbound-use-cases';
import { VaultInstanceTokens } from '../../../modules/assistant/application/instance-tokens';
import {
  ApproveOrderRequest,
  ConnectChannel,
  CreateAgent,
  CreateChannel,
  DeleteAgent,
  DeleteChannel,
  ListConversations,
  ListOrderRequests,
  RejectOrderRequest,
  SendStaffMessage,
  SetConversationStatus,
  UpdateAgent,
  UpdateChannel,
} from '../../../modules/assistant/application/management-use-cases';
import type {
  CreateInstanceRequest,
  LlmRequest,
  LlmResponse,
  MessagingGateway,
} from '../../../modules/assistant/application/ports';
import { AiJobWorker } from '../../../modules/assistant/application/ai-job-worker';
import { AGENT_TOOLS } from '../../../modules/assistant/domain/agent';
import { toolSpecs } from '../../../modules/assistant/domain/tools';
import { DrizzleAiJobQueue, DrizzleAiJobRepository } from '../../../modules/assistant/infrastructure/drizzle-ai-job.repository';
import {
  DrizzleAgentRepository,
  DrizzleChannelRepository,
  DrizzleConversationRepository,
  DrizzleOrderRequestRepository,
} from '../../../modules/assistant/infrastructure/drizzle-assistant.repositories';
import { DrizzleStoreRepository, DrizzleTenantRepository } from '../../../modules/tenancy/infrastructure/drizzle-repositories';
import {
  AuthenticateToken,
  CreateTenantForUser,
  DeleteClerkUser,
  GetMe,
  ResolveTenantAccess,
  UpsertClerkUser,
} from '../../../modules/identity/application/account-use-cases';
import {
  AcceptInvitation,
  ChangeMemberRole,
  InviteMember,
  ListInvitations,
  ListMembers,
  RemoveMember,
  RevokeInvitation,
} from '../../../modules/identity/application/team-use-cases';
import type { ClerkUserDirectory, TokenVerifier } from '../../../modules/identity/application/ports';
import {
  DrizzleInvitationRepository,
  DrizzleMembershipRepository,
  DrizzleUserRepository,
} from '../../../modules/identity/infrastructure/drizzle-identity.repositories';
import type { Actor, Role } from '../../domain/access';
import {
  BusinessRuleError,
  ConflictError,
  ForbiddenError,
  GatewayError,
  NotFoundError,
  PlanLimitError,
  UnauthenticatedError,
  ValidationError,
} from '../../domain/errors';
import { GetBillingOverview, HandleStripeWebhook, StartCheckout } from '../../../modules/billing/application/billing-use-cases';
import { PlanEntitlements } from '../../../modules/billing/application/entitlements';
import type { BillingEvent, BillingGateway, StripeSubscriptionView } from '../../../modules/billing/application/ports';
import { usageMonthStart } from '../../../modules/billing/domain/plans';
import { DrizzlePlanGrantRepository } from '../../../modules/billing/infrastructure/drizzle-plan-grant-repository';
import { planFixture, priceFixture, testCatalog } from '../../../modules/billing/infrastructure/testing/in-memory-plans';
import {
  DrizzleFeePeriodRepository,
  DrizzleRevenueRepository,
  DrizzleSubscriptionRepository,
  DrizzleTenantNames,
  DrizzleUsageRepository,
} from '../../../modules/billing/infrastructure/drizzle-repositories';
import { EnvelopeSecretVault } from '../crypto/envelope-secret-vault';
import { LocalKeyEncryptionKey } from '../crypto/local-key-encryption-key';
import * as schema from './schema';
import { TenantDatabase } from './tenant-database';
import type { EmailMessage, EmailSendResult, EmailSender } from '../../application/email-sender.port';
import { EmailStaffAlerts, EmailTeamNotifier } from '../../../modules/identity/infrastructure/email-notifiers';
import { EmailCheckoutNotifier } from '../../../modules/storefront/infrastructure/email-checkout-notifier';

class FakeMail implements EmailSender {
  sent: EmailMessage[] = [];
  result: EmailSendResult = { success: true, provider: 'fake' };
  throws = false;
  async send(message: EmailMessage): Promise<EmailSendResult> {
    if (this.throws) throw new Error('mail exploded');
    this.sent.push(message);
    return this.result;
  }
}

/** Notifications are fire and forget, so tests wait for them. */
async function eventually(condition: () => boolean, ms = 2_000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (condition()) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return condition();
}

// Requires a migrated database. TEST_DATABASE_URL must use the non-privileged runtime role.
const url = process.env.TEST_DATABASE_URL;

describe('database: RLS and repositories', { skip: url ? false : 'TEST_DATABASE_URL is not set' }, () => {
  let pool: Pool;
  let db: TenantDatabase;
  let vault: EnvelopeSecretVault;

  const users = () => new DrizzleUserRepository(db);
  const memberships = () => new DrizzleMembershipRepository(db);
  const invitations = () => new DrizzleInvitationRepository(db);
  const createUser = (email = `user-${randomUUID().slice(0, 8)}@example.com`) =>
    new UpsertClerkUser(db, users()).execute({ clerkUserId: `user_${randomUUID()}`, email, emailVerified: true, name: 'Test User' });
  // A tenant is created the real way: a user onboards and becomes its owner
  const createTenant = async (name = 'Tenant', owner?: Awaited<ReturnType<typeof createUser>>) => {
    const user = owner ?? (await createUser());
    const tenant = await new CreateTenantForUser(db, new DrizzleTenantRepository(db), memberships()).execute(user.id, { name });
    return { ...tenant, owner: user };
  };
  const actorOf = (tenant: { id: string }, user: { id: string }, role: Role = 'owner'): Actor => ({
    userId: user.id,
    tenantId: tenant.id,
    role,
  });
  const createStore = (tenantId: string, slug = `loja-${randomUUID().slice(0, 8)}`) =>
    new CreateStore(db, new DrizzleStoreRepository(db)).execute(tenantId, { name: 'Loja', slug });
  const createCustomer = (tenantId: string, kind: 'retail' | 'wholesale' = 'retail') =>
    new CreateCustomer(db, new DrizzleCustomerRepository(db)).execute(tenantId, { name: 'Cliente', kind });
  const createProduct = (tenantId: string, extra: { wholesalePriceCents?: number } = {}) =>
    new CreateProduct(db, new DrizzleProductRepository(db)).execute(tenantId, {
      sku: `SKU-${randomUUID().slice(0, 8)}`,
      name: 'Produto',
      retailPriceCents: 10_000,
      ...extra,
    });

  const orders = () => new DrizzleOrderRepository(db);
  const createOrder = {
    run: (tenantId: string, input: Parameters<CreateOrder['execute']>[1]) =>
      new CreateOrder(db, orders(), new DrizzleOrderingCatalog(db)).execute(tenantId, input),
  };

  before(() => {
    pool = new Pool({ connectionString: url, max: 5 });
    db = new TenantDatabase(drizzle({ client: pool, schema }));
    vault = new EnvelopeSecretVault([new LocalKeyEncryptionKey('k1', randomBytes(32))], 'k1');
  });

  after(async () => {
    await pool.end();
  });

  it('connects with a role that cannot bypass RLS', async () => {
    const { rows } = await pool.query('select rolsuper, rolbypassrls from pg_roles where rolname = current_user');
    assert.deepEqual(rows[0], { rolsuper: false, rolbypassrls: false });
  });

  it('has RLS enabled and forced on every tenant-scoped table', async () => {
    const { rows } = await pool.query<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(`
      select c.relname, c.relrowsecurity, c.relforcerowsecurity
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind = 'r'
        and (c.relname in ('tenants', 'users') or exists (
          select 1 from information_schema.columns col
          where col.table_schema = 'public' and col.table_name = c.relname and col.column_name = 'tenant_id'))`);
    assert.ok(rows.length >= 12, `expected at least 12 tables, found ${rows.length}`);
    for (const row of rows) {
      assert.equal(row.relrowsecurity && row.relforcerowsecurity, true, `${row.relname} must enable and force RLS`);
    }
  });

  it('isolates tenants and fails closed without a tenant context', async () => {
    const [a, b] = await Promise.all([createTenant('Tenant A'), createTenant('Tenant B')]);
    await createProduct(a.id);

    const listFor = (tenantId: string) =>
      db.run(tenantId, () => db.tx.select().from(schema.products));
    assert.equal((await listFor(a.id)).length, 1);
    assert.equal((await listFor(b.id)).length, 0);

    const unscoped = await pool.query('select count(*)::int as n from products');
    assert.equal(unscoped.rows[0].n, 0, 'no tenant context must see no rows');
    const tenants = await pool.query('select count(*)::int as n from tenants');
    assert.equal(tenants.rows[0].n, 0);
  });

  it('rejects writing rows that belong to another tenant', async () => {
    const [a, b] = await Promise.all([createTenant('Tenant A'), createTenant('Tenant B')]);
    await assert.rejects(
      db.run(a.id, () =>
        db.tx.insert(schema.products).values({ tenantId: b.id, sku: 'X-1', name: 'Forged', retailPriceCents: 1 }),
      ),
    );

    const product = await createProduct(b.id);
    const updated = await db.run(a.id, () =>
      db.tx.update(schema.products).set({ name: 'hacked' }).where(eq(schema.products.id, product.id)).returning(),
    );
    assert.equal(updated.length, 0, 'another tenant must not be able to update the row');
  });

  it('blocks cross-tenant references through composite foreign keys', async () => {
    const [a, b] = await Promise.all([createTenant('Tenant A'), createTenant('Tenant B')]);
    const foreignStore = await createStore(b.id);
    const customer = await createCustomer(a.id);
    await assert.rejects(
      createOrder.run(a.id, {
        storeId: foreignStore.id,
        customerId: customer.id,
        items: [{ description: 'Item', quantity: 1, unitPriceCents: 100 }],
      }),
      ValidationError,
    );
  });

  it('keeps store slugs unique across tenants', async () => {
    const [a, b] = await Promise.all([createTenant('Tenant A'), createTenant('Tenant B')]);
    const slug = `unica-${randomUUID().slice(0, 8)}`;
    await createStore(a.id, slug);
    await assert.rejects(createStore(b.id, slug), ConflictError);
  });

  it('runs the order and shipment flow, pricing wholesale from the catalog', async () => {
    const tenant = await createTenant('Flow');
    const store = await createStore(tenant.id);
    const customer = await createCustomer(tenant.id, 'wholesale');
    const product = await createProduct(tenant.id, { wholesalePriceCents: 8_000 });

    const order = await createOrder.run(tenant.id, {
      storeId: store.id,
      customerId: customer.id,
      items: [{ productId: product.id, quantity: 10 }],
    });
    assert.equal(order.totalCents, 80_000);
    assert.equal(order.status, 'pending_payment');
    const itemId = order.items[0]!.id;

    await new MarkOrderPaid(db, orders()).execute(tenant.id, order.id);
    const addShipment = new AddShipment(db, orders());
    const first = await addShipment.execute(tenant.id, order.id, { items: [{ orderItemId: itemId, quantity: 6 }], carrier: 'Correios' });
    const second = await addShipment.execute(tenant.id, order.id, { items: [{ orderItemId: itemId, quantity: 4 }], carrier: 'Jadlog' });

    const update = new UpdateShipment(db, orders());
    await update.execute(tenant.id, order.id, first.id, {
      trackingCode: 'AB123456789BR',
      estimatedDeliveryDate: '2026-12-20',
      contactName: 'Maria',
      status: 'posted',
    });
    for (const shipment of [first, second]) {
      await update.execute(tenant.id, order.id, shipment.id, { status: 'posted' });
      await update.execute(tenant.id, order.id, shipment.id, { status: 'delivered' });
    }

    const final = await new GetOrder(db, orders()).execute(tenant.id, order.id);
    assert.equal(final.status, 'completed');
    assert.equal(final.shipments.length, 2);
    const stored = final.shipments.find((shipment) => shipment.id === first.id)!;
    assert.equal(stored.trackingCode, 'AB123456789BR');
    assert.equal(stored.estimatedDeliveryDate, '2026-12-20');
    assert.deepEqual(stored.items, [{ orderItemId: itemId, quantity: 6 }]);
  });

  it('serializes concurrent shipments so an item is never over-allocated', async () => {
    const tenant = await createTenant('Race');
    const store = await createStore(tenant.id);
    const customer = await createCustomer(tenant.id);
    const order = await createOrder.run(tenant.id, {
      storeId: store.id,
      customerId: customer.id,
      items: [{ description: 'Lote', quantity: 5, unitPriceCents: 1_000 }],
    });
    await new MarkOrderPaid(db, orders()).execute(tenant.id, order.id);
    const itemId = order.items[0]!.id;

    const addShipment = new AddShipment(db, orders());
    const attempts = await Promise.allSettled(
      Array.from({ length: 4 }, () => addShipment.execute(tenant.id, order.id, { items: [{ orderItemId: itemId, quantity: 5 }] })),
    );
    assert.equal(attempts.filter((attempt) => attempt.status === 'fulfilled').length, 1);
    for (const attempt of attempts) {
      if (attempt.status === 'rejected') assert.ok(attempt.reason instanceof BusinessRuleError);
    }
    const final = await new GetOrder(db, orders()).execute(tenant.id, order.id);
    assert.equal(final.shipments.length, 1);
  });

  it('stores gateway secrets encrypted and never returns them', async () => {
    const tenant = await createTenant('Pay');
    const store = await createStore(tenant.id);
    const secretKey = 'sk_test_0123456789abcdefghij';

    const repository = new DrizzleGatewayCredentialRepository(db);
    const saved = await new SaveGatewayCredentials(db, repository, vault).execute(tenant.id, store.id, 'pagarme', {
      secretKey,
      publicKey: 'pk_test_0123456789abcdefghij',
    });
    assert.ok(saved.webhookPassword.length >= 32);

    const row = await db.run(tenant.id, async () => (await db.tx.select().from(schema.paymentCredentials))[0]!);
    assert.ok(!row.secretCiphertext.includes(secretKey));
    assert.notEqual(row.webhookPasswordHash, saved.webhookPassword);
    assert.equal(await vault.decrypt(row.secretCiphertext, { tenantId: tenant.id, purpose: secretPurpose('pagarme', store.id) }), secretKey);

    const status = await new GetGatewayCredentialStatus(db, repository).execute(tenant.id, store.id, 'pagarme');
    assert.equal(status.configured, true);
    assert.ok(!JSON.stringify(status).includes(secretKey));

    await assert.rejects(
      new SaveGatewayCredentials(db, repository, vault).execute(tenant.id, randomUUID(), 'pagarme', { secretKey }),
      NotFoundError,
    );
  });

  describe('identity and team', () => {
    const inviteMember = (clock?: { newId: () => string; now: () => Date }) =>
      new InviteMember(db, memberships(), invitations(), clock);
    const acceptInvitation = () => new AcceptInvitation(db, memberships(), invitations());
    const changeRole = () => new ChangeMemberRole(db, memberships());
    const removeMember = () => new RemoveMember(db, memberships());
    const listMembers = () => new ListMembers(db, memberships());

    async function addMember(tenant: { id: string; owner: { id: string; email: string | null } }, role: 'admin' | 'operator' | 'support') {
      const user = await createUser();
      const invite = await inviteMember().execute(actorOf(tenant, tenant.owner), { email: user.email, role });
      await acceptInvitation().execute(user, invite.token);
      const member = (await listMembers().execute(actorOf(tenant, tenant.owner))).find((entry) => entry.userId === user.id)!;
      return { user, member };
    }

    it('shows each user only their own tenants and fails closed without a user scope', async () => {
      const [a, b] = await Promise.all([createTenant('Tenant A'), createTenant('Tenant B')]);
      const meA = await new GetMe(db, memberships()).execute(a.owner);
      assert.deepEqual(meA.tenants.map((tenant) => tenant.tenantId), [a.id]);
      assert.equal(meA.tenants[0]!.role, 'owner');
      const meB = await new GetMe(db, memberships()).execute(b.owner);
      assert.deepEqual(meB.tenants.map((tenant) => tenant.tenantId), [b.id]);

      for (const table of ['users', 'memberships', 'invitations']) {
        const { rows } = await pool.query(`select count(*)::int as n from ${table}`);
        assert.equal(rows[0].n, 0, `${table} must be empty without any scope`);
      }
    });

    it('only resolves tenant access for actual members', async () => {
      const a = await createTenant('Tenant A');
      const stranger = await createUser();
      const access = new ResolveTenantAccess(db, memberships());
      assert.equal((await access.execute(a.owner.id, a.id)).role, 'owner');
      await assert.rejects(access.execute(stranger.id, a.id), ForbiddenError);
    });

    it('limits how many tenants one user can own', async () => {
      const owner = await createUser();
      for (let index = 0; index < 5; index++) await createTenant(`Tenant ${index}`, owner);
      await assert.rejects(createTenant('One too many', owner), BusinessRuleError);
    });

    it('lists only the members of the current tenant', async () => {
      const [a, b] = await Promise.all([createTenant('Tenant A'), createTenant('Tenant B')]);
      const members = await listMembers().execute(actorOf(a, a.owner));
      assert.deepEqual(members.map((member) => member.userId), [a.owner.id]);
      const seen = await db.run(b.id, () => db.tx.select().from(schema.users));
      assert.deepEqual(seen.map((user) => user.id), [b.owner.id], 'users of other tenants must be invisible');
    });

    it('runs the invitation flow: tokens are single-use, bound to the invited email, and re-inviting replaces the link', async () => {
      const tenant = await createTenant('Team Co');
      const owner = actorOf(tenant, tenant.owner);
      const invitee = await createUser();

      const first = await inviteMember().execute(owner, { email: invitee.email, role: 'operator' });
      const second = await inviteMember().execute(owner, { email: invitee.email, role: 'operator' });
      assert.equal((await new ListInvitations(db, invitations()).execute(owner)).length, 1);

      await assert.rejects(acceptInvitation().execute(invitee, first.token), ValidationError, 'replaced link must be dead');
      const wrongPerson = await createUser();
      await assert.rejects(acceptInvitation().execute(wrongPerson, second.token), ValidationError);
      await assert.rejects(acceptInvitation().execute({ ...invitee, emailVerified: false }, second.token), ForbiddenError);

      const accepted = await acceptInvitation().execute(invitee, second.token);
      assert.deepEqual(accepted, { tenantId: tenant.id, role: 'operator' });
      await assert.rejects(acceptInvitation().execute(invitee, second.token), ValidationError, 'tokens are single use');
      await assert.rejects(inviteMember().execute(owner, { email: invitee.email, role: 'admin' }), ConflictError);
      assert.equal((await listMembers().execute(owner)).length, 2);
    });

    it('rejects expired invitations', async () => {
      const tenant = await createTenant('Team Co');
      const invitee = await createUser();
      const longAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
      const invite = await inviteMember({ newId: randomUUID, now: () => longAgo }).execute(actorOf(tenant, tenant.owner), {
        email: invitee.email,
        role: 'support',
      });
      await assert.rejects(acceptInvitation().execute(invitee, invite.token), ValidationError);
    });

    it('enforces role rules', async () => {
      const tenant = await createTenant('Rules Co');
      const owner = actorOf(tenant, tenant.owner);
      const { member: adminMember, user: adminUser } = await addMember(tenant, 'admin');
      const { member: operatorMember, user: operatorUser } = await addMember(tenant, 'operator');
      const admin = actorOf(tenant, adminUser, 'admin');
      const operator = actorOf(tenant, operatorUser, 'operator');
      const ownerMember = (await listMembers().execute(owner)).find((member) => member.userId === tenant.owner.id)!;

      await assert.rejects(changeRole().execute(operator, adminMember.id, 'support'), ForbiddenError);
      await assert.rejects(changeRole().execute(admin, operatorMember.id, 'owner'), ForbiddenError);
      await assert.rejects(changeRole().execute(admin, ownerMember.id, 'admin'), ForbiddenError);
      await assert.rejects(changeRole().execute(owner, operatorMember.id, 'superuser'), ValidationError);
      await assert.rejects(changeRole().execute(owner, randomUUID(), 'admin'), NotFoundError);
      await assert.rejects(removeMember().execute(operator, adminMember.id), ForbiddenError);
      await assert.rejects(removeMember().execute(admin, ownerMember.id), ForbiddenError);
      await assert.rejects(inviteMember().execute(operator, { email: 'x@example.com', role: 'support' }), ForbiddenError);

      assert.deepEqual(await changeRole().execute(admin, operatorMember.id, 'support'), { id: operatorMember.id, role: 'support' });
      await removeMember().execute(operator, operatorMember.id); // leaving on one's own
      assert.equal((await listMembers().execute(owner)).length, 2);
    });

    it('never leaves a tenant without an owner', async () => {
      const tenant = await createTenant('Solo Co');
      const owner = actorOf(tenant, tenant.owner);
      const ownerMember = (await listMembers().execute(owner))[0]!;
      await assert.rejects(changeRole().execute(owner, ownerMember.id, 'admin'), BusinessRuleError);
      await assert.rejects(removeMember().execute(owner, ownerMember.id), BusinessRuleError);
    });

    it('keeps one owner when two owners demote each other concurrently', async () => {
      const tenant = await createTenant('Duo Co');
      const owner1 = actorOf(tenant, tenant.owner);
      const { user: secondUser, member: secondMember } = await addMember(tenant, 'admin');
      await changeRole().execute(owner1, secondMember.id, 'owner');
      const owner2 = actorOf(tenant, secondUser);
      const firstMember = (await listMembers().execute(owner1)).find((member) => member.userId === tenant.owner.id)!;

      const outcomes = await Promise.allSettled([
        changeRole().execute(owner1, secondMember.id, 'admin'),
        changeRole().execute(owner2, firstMember.id, 'admin'),
      ]);
      assert.equal(outcomes.filter((outcome) => outcome.status === 'fulfilled').length, 1);
      const rejected = outcomes.find((outcome) => outcome.status === 'rejected');
      assert.ok(rejected?.status === 'rejected' && rejected.reason instanceof BusinessRuleError);
      const owners = (await listMembers().execute(owner1)).filter((member) => member.role === 'owner');
      assert.equal(owners.length, 1);
    });

    it('unlinks and anonymizes a deleted Clerk user, and provisions unknown users on first request', async () => {
      const tenant = await createTenant('Delete Co');
      const { user } = await addMember(tenant, 'operator');

      const verifier: TokenVerifier = {
        verify: async (token) => ({ clerkUserId: token.replace('token-for:', '') }),
      };
      const unknownClerkId = `user_${randomUUID()}`;
      const directory: ClerkUserDirectory = {
        fetch: async (id) => (id === unknownClerkId ? { clerkUserId: id, email: 'jit@example.com', emailVerified: true, name: 'Just In Time' } : null),
      };
      const authenticate = new AuthenticateToken(db, verifier, users(), directory);

      const provisioned = await authenticate.execute(`token-for:${unknownClerkId}`);
      assert.equal(provisioned.email, 'jit@example.com');
      assert.equal((await authenticate.execute(`token-for:${unknownClerkId}`)).id, provisioned.id, 'provisioning is idempotent');
      await assert.rejects(authenticate.execute('token-for:user_missing'), UnauthenticatedError);

      assert.equal((await authenticate.execute(`token-for:${user.clerkUserId}`)).id, user.id);
      await new DeleteClerkUser(db, users(), memberships()).execute(user.clerkUserId);
      await assert.rejects(authenticate.execute(`token-for:${user.clerkUserId}`), UnauthenticatedError);
      assert.equal((await new GetMe(db, memberships()).execute(user)).tenants.length, 0);
      assert.equal((await listMembers().execute(actorOf(tenant, tenant.owner))).length, 1);
      const row = await db.runAsSystem(async () => (await db.tx.select().from(schema.users).where(eq(schema.users.id, user.id)))[0]!);
      assert.equal(row.email, null);
      assert.equal(row.name, null);
      assert.ok(row.deletedAt);
    });
  });

  describe('payments (Pagar.me, BYO credentials)', () => {
    class FakeGateway implements PaymentGateway {
      linkCalls: { secretKey: string; request: PaymentLinkRequest }[] = [];
      providerOrders = new Map<string, ProviderOrder>();

      async createPaymentLink(secretKey: string, request: PaymentLinkRequest) {
        await new Promise((resolve) => setTimeout(resolve, 30)); // widens the race window
        this.linkCalls.push({ secretKey, request });
        return { providerLinkId: `pl_${this.linkCalls.length}`, url: `https://checkout.test/${this.linkCalls.length}` };
      }

      async getOrder(_secretKey: string, providerOrderId: string) {
        const order = this.providerOrders.get(providerOrderId);
        if (!order) throw new Error(`unexpected provider order ${providerOrderId}`);
        return order;
      }

      refundCharge(): Promise<never> {
        return Promise.reject(new Error('refunds are covered by the refund tests'));
      }
    }

    const SECRET = 'sk_test_0123456789abcdefghij';

    async function setup(options: { credentials?: boolean } = {}) {
      const gateway = new FakeGateway();
      const tenant = await createTenant('Pay Co');
      const store = await createStore(tenant.id);
      const customer = await createCustomer(tenant.id);
      const order = await createOrder.run(tenant.id, {
        storeId: store.id,
        customerId: customer.id,
        items: [{ description: 'Lote de celulares', quantity: 2, unitPriceCents: 450_000 }],
      });
      const credentialsRepo = new DrizzleGatewayCredentialRepository(db);
      const webhook = options.credentials === false
        ? null
        : await new SaveGatewayCredentials(db, credentialsRepo, vault, 'https://api.example.com').execute(tenant.id, store.id, 'pagarme', {
            secretKey: SECRET,
          });
      const payments = new DrizzlePaymentRepository(db);
      const createLink = new CreatePaymentLink(db, orders(), credentialsRepo, payments, gateway, vault);
      const handle = new HandlePagarmeWebhook(db, orders(), credentialsRepo, payments, new DrizzleWebhookEventRepository(db), gateway, vault, undefined, new RefundReconciler(new DrizzleRefundRepository(db), payments));
      const chargeOf = (over: Partial<ProviderCharge> = {}): ProviderCharge => ({
        id: 'ch_1', status: 'paid', paymentMethod: 'credit_card', amountCents: order.totalCents, paidAmountCents: order.totalCents, canceledAmountCents: 0, ...over,
      });
      const paidOrder = (over: Partial<ProviderOrder> = {}): ProviderOrder => ({
        id: 'or_1', code: order.id, status: 'paid', amountCents: order.totalCents, charges: [chargeOf()], ...over,
      });
      const send = (type: string, data: unknown, id = `hook_${randomUUID()}`, creds = webhook) =>
        handle.execute({
          storeId: store.id,
          username: creds?.webhookUsername ?? 'none',
          password: creds?.webhookPassword ?? 'none',
          event: { id, type, data },
        });
      const orderStatus = async () => (await new GetOrder(db, orders()).execute(tenant.id, order.id)).status;
      return { gateway, tenant, store, order, webhook, createLink, payments, send, paidOrder, chargeOf, orderStatus, credentialsRepo };
    }

    it('creates the payment link with the decrypted tenant key, and never issues two for one order', async () => {
      const ctx = await setup();
      assert.equal(ctx.webhook?.webhookUrl, `https://api.example.com/webhooks/pagarme/${ctx.store.id}`);

      const attempts = await Promise.all([ctx.createLink.execute(ctx.tenant.id, ctx.order.id), ctx.createLink.execute(ctx.tenant.id, ctx.order.id)]);
      assert.equal(ctx.gateway.linkCalls.length, 1, 'concurrent calls must create a single link');
      assert.equal(attempts[0].id, attempts[1].id);

      const call = ctx.gateway.linkCalls[0]!;
      assert.equal(call.secretKey, SECRET);
      assert.equal(call.request.orderCode, ctx.order.id);
      assert.equal(call.request.totalCents, 900_000);
      assert.deepEqual(call.request.items, [{ name: 'Lote de celulares', unitAmountCents: 450_000, quantity: 2 }]);

      const again = await ctx.createLink.execute(ctx.tenant.id, ctx.order.id);
      assert.equal(again.checkoutUrl, 'https://checkout.test/1');
      assert.equal((await new ListOrderPayments(db, ctx.payments).execute(ctx.tenant.id, ctx.order.id)).length, 1);
    });

    it('refuses to charge without credentials, with bad options, or for orders that are not pending', async () => {
      const bare = await setup({ credentials: false });
      await assert.rejects(bare.createLink.execute(bare.tenant.id, bare.order.id), BusinessRuleError);

      const ctx = await setup();
      await assert.rejects(ctx.createLink.execute(ctx.tenant.id, ctx.order.id, { acceptedMethods: ['cash'] }), ValidationError);
      await assert.rejects(ctx.createLink.execute(ctx.tenant.id, ctx.order.id, { maxInstallments: 40 }), ValidationError);
      await assert.rejects(ctx.createLink.execute(ctx.tenant.id, randomUUID()), NotFoundError);
      await new MarkOrderPaid(db, orders()).execute(ctx.tenant.id, ctx.order.id);
      await assert.rejects(ctx.createLink.execute(ctx.tenant.id, ctx.order.id), BusinessRuleError);
    });

    it('authenticates webhooks and never reveals which part was wrong', async () => {
      const ctx = await setup();
      ctx.gateway.providerOrders.set('or_1', ctx.paidOrder());
      const event = { id: 'or_1' };
      await assert.rejects(ctx.send('order.paid', event, undefined, { ...ctx.webhook!, webhookPassword: 'wrong' }), UnauthenticatedError);
      await assert.rejects(ctx.send('order.paid', event, undefined, { ...ctx.webhook!, webhookUsername: 'wh_nobody' }), UnauthenticatedError);
      await assert.rejects(
        new HandlePagarmeWebhook(db, orders(), ctx.credentialsRepo, ctx.payments, new DrizzleWebhookEventRepository(db), ctx.gateway, vault).execute({
          storeId: randomUUID(), username: ctx.webhook!.webhookUsername, password: ctx.webhook!.webhookPassword, event: { type: 'order.paid', data: event },
        }),
        UnauthenticatedError,
      );
      assert.equal(await ctx.orderStatus(), 'pending_payment');
    });

    it('marks the order as paid only when Pagar.me confirms it, and ignores replays', async () => {
      const ctx = await setup();
      await ctx.createLink.execute(ctx.tenant.id, ctx.order.id);

      ctx.gateway.providerOrders.set('or_1', ctx.paidOrder({ status: 'pending' }));
      assert.deepEqual(await ctx.send('order.paid', { id: 'or_1' }), { handled: false, reason: 'not_confirmed_by_provider' });
      assert.equal(await ctx.orderStatus(), 'pending_payment', 'a forged claim must not change anything');

      ctx.gateway.providerOrders.set('or_1', ctx.paidOrder({ amountCents: 1 }));
      assert.deepEqual(await ctx.send('order.paid', { id: 'or_1' }), { handled: false, reason: 'amount_below_order_total' });

      ctx.gateway.providerOrders.set('or_1', ctx.paidOrder());
      assert.deepEqual(await ctx.send('ignored.type', {}), { handled: false, reason: 'ignored_event' });
      const eventId = `hook_${randomUUID()}`;
      assert.deepEqual(await ctx.send('order.paid', { id: 'or_1' }, eventId), { handled: true });
      assert.equal(await ctx.orderStatus(), 'paid');
      const [payment] = await new ListOrderPayments(db, ctx.payments).execute(ctx.tenant.id, ctx.order.id);
      assert.equal(payment!.status, 'paid');
      assert.equal(payment!.providerOrderId, 'or_1');

      assert.deepEqual(await ctx.send('order.paid', { id: 'or_1' }, eventId), { handled: false, reason: 'duplicate' });
    });

    it('accepts a higher paid amount (installment interest) and records refunds', async () => {
      const ctx = await setup();
      ctx.gateway.providerOrders.set('or_1', ctx.paidOrder({ amountCents: ctx.order.totalCents + 25_000 }));
      assert.deepEqual(await ctx.send('order.paid', { id: 'or_1' }), { handled: true });
      assert.equal(await ctx.orderStatus(), 'paid');

      ctx.gateway.providerOrders.set('or_1', ctx.paidOrder({ charges: [ctx.chargeOf({ status: 'refunded', amountCents: ctx.order.totalCents + 25_000, paidAmountCents: ctx.order.totalCents + 25_000, canceledAmountCents: ctx.order.totalCents + 25_000 })] }));
      assert.deepEqual(await ctx.send('charge.refunded', { id: 'ch_1', order: { id: 'or_1' } }), { handled: true });
      const [payment] = await new ListOrderPayments(db, ctx.payments).execute(ctx.tenant.id, ctx.order.id);
      assert.equal(payment!.status, 'refunded');
      assert.equal(await ctx.orderStatus(), 'paid', 'refunds are handled by a person, not by flipping the order back');
    });

    it('does not resurrect a cancelled order and ignores orders from another store or tenant', async () => {
      const ctx = await setup();
      await new CancelOrder(db, orders()).execute(ctx.tenant.id, ctx.order.id);
      ctx.gateway.providerOrders.set('or_1', ctx.paidOrder());
      assert.deepEqual(await ctx.send('order.paid', { id: 'or_1' }), { handled: true });
      assert.equal(await ctx.orderStatus(), 'cancelled');
      const [payment] = await new ListOrderPayments(db, ctx.payments).execute(ctx.tenant.id, ctx.order.id);
      assert.equal(payment!.status, 'paid', 'the payment record shows money arrived for a cancelled order');

      // Tenant B holds its own valid credentials but names tenant A's order in the provider reply
      const other = await setup();
      other.gateway.providerOrders.set('or_x', { id: 'or_x', code: ctx.order.id, status: 'paid', amountCents: 999_999_999, charges: [] });
      assert.deepEqual(await other.send('order.paid', { id: 'or_x' }), { handled: false, reason: 'unknown_order' });
    });
  });

  describe('store domains and public resolution', () => {
    const PLATFORM = 'plataforma.com';
    const vercel = new FakeVercel();
    let provisioner: VercelDomainProvisioner;
    before(async () => {
      provisioner = new VercelDomainProvisioner({ apiToken: vercel.validToken, projectId: vercel.projectId, apiUrl: await vercel.start(), log: () => undefined });
    });
    after(() => vercel.stop());
    const domainsRepo = () => new DrizzleStoreDomainRepository(db);
    const addDomain = () => new AddStoreDomain(db, domainsRepo(), provisioner, PLATFORM);
    const verifyDomain = () => new VerifyStoreDomain(db, domainsRepo(), provisioner);
    const resolve = () => new ResolveStorefront(db, new DrizzleStorefrontDirectory(db), PLATFORM);
    const host = () => `loja${randomUUID().slice(0, 6)}.cliente.com.br`;

    it('registers a custom domain, shows the DNS to configure, and only activates once Vercel sees it configured', async () => {
      const tenant = await createTenant('Domain Co');
      const store = await createStore(tenant.id);
      const hostname = host();

      const added = await addDomain().execute(tenant.id, store.id, hostname.toUpperCase());
      assert.equal(added.hostname, hostname);
      assert.equal(added.status, 'pending');
      assert.equal(added.provider, 'vercel');
      assert.deepEqual(added.dnsInstructions, [{ type: 'CNAME', host: hostname, value: 'cname.vercel-dns.com', purpose: 'Points the subdomain to your store' }]);
      assert.match(added.statusReason ?? '', /does not point/);
      const [listed] = await new ListStoreDomains(db, domainsRepo()).execute(tenant.id, store.id);
      assert.deepEqual(listed!.dnsInstructions, added.dnsInstructions, 'the instructions are stored and listed');
      assert.equal(await resolve().execute({ host: hostname }), null, 'a pending domain must not serve the store');

      assert.equal((await verifyDomain().execute(tenant.id, store.id, added.id)).status, 'pending');
      vercel.dnsConfigured.add(hostname);
      const verified = await verifyDomain().execute(tenant.id, store.id, added.id);
      assert.equal(verified.status, 'active');
      assert.equal(verified.statusReason, null);
      assert.ok(verified.verifiedAt);

      const storefront = await resolve().execute({ host: hostname });
      assert.deepEqual(storefront, { slug: store.slug, name: store.name, mode: 'custom_domain', customDomain: hostname, redirectToSlug: null, externalFrontendUrl: null });
      assert.ok(!('tenantId' in storefront) && !('storeId' in storefront), 'public responses must not expose internal ids');

      const viaPath = await resolve().execute({ host: PLATFORM, slug: store.slug });
      assert.equal(viaPath?.customDomain, hostname, 'path access learns the canonical custom domain');
      const viaSubdomain = await resolve().execute({ host: `${store.slug}.${PLATFORM}` });
      assert.equal(viaSubdomain, null, 'platform subdomains are not stores');
      assert.equal(await resolve().execute({ host: `www.${PLATFORM}`, slug: store.slug }).then((found) => found?.mode), 'path');

      await new RemoveStoreDomain(db, domainsRepo(), provisioner).execute(tenant.id, store.id, added.id);
      assert.equal(await resolve().execute({ host: hostname }), null);
      assert.ok(!vercel.domains.has(hostname), 'the hostname was detached from the Vercel project');
    });

    it('a store has either an external frontend (main address) or a custom domain, never both', async () => {
      const tenant = await createTenant('Exclusive Co');
      const store = await createStore(tenant.id);
      const update = new UpdateStore(db, new DrizzleStoreRepository(db));
      const main = 'https://loja.exemplo.com.br';

      await update.execute(tenant.id, store.id, { externalFrontendUrl: main, allowedOrigins: ['https://outra.exemplo.com.br'] });
      await assert.rejects(addDomain().execute(tenant.id, store.id, host()), BusinessRuleError, 'no custom domain with an external frontend');
      assert.deepEqual(await resolve().execute({ host: PLATFORM, slug: store.slug }).then((found) => [found?.externalFrontendUrl, found?.customDomain]), [main, null]);

      await update.execute(tenant.id, store.id, { externalFrontendUrl: null });
      const cleared = await db.run(tenant.id, () => new DrizzleStoreRepository(db).findById(store.id));
      assert.deepEqual(cleared?.allowedOrigins, [], 'the extra origins go with the main address');
      const hostname = host();
      const added = await addDomain().execute(tenant.id, store.id, hostname);
      await assert.rejects(update.execute(tenant.id, store.id, { externalFrontendUrl: main }), BusinessRuleError, 'no external frontend with a custom domain');

      // A domain that was active before the main address was set (legacy data) stops serving the store
      vercel.dnsConfigured.add(hostname);
      await verifyDomain().execute(tenant.id, store.id, added.id);
      assert.equal((await resolve().execute({ host: hostname }))?.slug, store.slug);
      await db.run(tenant.id, () => db.tx.execute(sql`update stores set external_frontend_url = ${main} where id = ${store.id}`));
      assert.equal(await resolve().execute({ host: hostname }), null);
    });

    it('keeps the domain (and the Vercel attachment) when Vercel cannot release it, so it can be removed again', async () => {
      const tenant = await createTenant('Remove Co');
      const store = await createStore(tenant.id);
      const hostname = host();
      const added = await addDomain().execute(tenant.id, store.id, hostname);

      vercel.script.set('DELETE /v9/projects', [{ status: 500 }]);
      await assert.rejects(new RemoveStoreDomain(db, domainsRepo(), provisioner).execute(tenant.id, store.id, added.id), GatewayError);
      assert.equal((await new ListStoreDomains(db, domainsRepo()).execute(tenant.id, store.id)).length, 1);

      await new RemoveStoreDomain(db, domainsRepo(), provisioner).execute(tenant.id, store.id, added.id);
      assert.equal((await new ListStoreDomains(db, domainsRepo()).execute(tenant.id, store.id)).length, 0);
    });

    it('only accepts the vercel and development providers (the migration retired manual and cloudflare)', async () => {
      const tenant = await createTenant('Provider Co');
      const store = await createStore(tenant.id);
      await assert.rejects(
        db.run(tenant.id, () => db.tx.execute(sql`insert into store_domains (tenant_id, store_id, hostname, provider) values (${tenant.id}, ${store.id}, ${host()}, 'cloudflare')`)),
        (error: Error) => /store_domains_provider_check/.test(`${error.message} ${String((error.cause as Error | undefined)?.message)}`),
      );
    });

    it('keeps hostnames unique across tenants and validates what can be registered', async () => {
      const [a, b] = await Promise.all([createTenant('Tenant A'), createTenant('Tenant B')]);
      const [storeA, storeB] = await Promise.all([createStore(a.id), createStore(b.id)]);
      const hostname = host();
      await addDomain().execute(a.id, storeA.id, hostname);

      await assert.rejects(addDomain().execute(b.id, storeB.id, hostname), ConflictError);
      await assert.rejects(addDomain().execute(a.id, storeB.id, host()), NotFoundError, 'a tenant cannot attach domains to another tenant\'s store');
      await assert.rejects(addDomain().execute(a.id, storeA.id, `loja.${PLATFORM}`), ValidationError);
      await assert.rejects(addDomain().execute(a.id, storeA.id, PLATFORM), ValidationError, 'the platform domain itself');
      await assert.rejects(addDomain().execute(a.id, storeA.id, `www.${PLATFORM}`), /cannot be used as a custom domain/);
      await assert.rejects(addDomain().execute(a.id, storeA.id, `a.b.${PLATFORM.toUpperCase()}.`), ValidationError);
      await assert.rejects(addDomain().execute(a.id, storeA.id, 'https://x.com/path'), ValidationError);
      assert.equal((await new ListStoreDomains(db, domainsRepo()).execute(b.id, storeB.id)).length, 0);

      for (let i = 0; i < 4; i++) await addDomain().execute(a.id, storeA.id, host());
      await assert.rejects(addDomain().execute(a.id, storeA.id, host()), BusinessRuleError, 'at most 5 domains per store');
    });

    it('redirects former slugs, reserves them forever, and hides suspended stores', async () => {
      const [a, b] = await Promise.all([createTenant('Tenant A'), createTenant('Tenant B')]);
      const store = await createStore(a.id, `antiga-${randomUUID().slice(0, 6)}`);
      const oldSlug = store.slug;
      const newSlug = `nova-${randomUUID().slice(0, 6)}`;
      const update = new UpdateStore(db, new DrizzleStoreRepository(db));

      const renamed = await update.execute(a.id, store.id, { slug: newSlug, name: 'Loja Renomeada' });
      assert.equal(renamed.slug, newSlug);

      assert.deepEqual(await resolve().execute({ host: PLATFORM, slug: oldSlug }), {
        slug: newSlug, name: 'Loja Renomeada', mode: 'path', customDomain: null, redirectToSlug: newSlug, externalFrontendUrl: null,
      });
      assert.equal((await resolve().execute({ host: PLATFORM, slug: newSlug }))?.redirectToSlug, null);

      await assert.rejects(createStore(b.id, oldSlug), ConflictError, 'former slugs stay reserved');
      const other = await createStore(b.id);
      await assert.rejects(update.execute(b.id, other.id, { slug: oldSlug }), ConflictError);
      await assert.rejects(update.execute(b.id, other.id, { slug: newSlug }), ConflictError);
      await assert.rejects(update.execute(a.id, other.id, { name: 'Hijack' }), NotFoundError, 'another tenant cannot edit it');
      await assert.rejects(update.execute(a.id, store.id, {}), ValidationError);
      await assert.rejects(update.execute(a.id, store.id, { slug: 'admin' }), ValidationError);

      const back = await update.execute(a.id, store.id, { slug: oldSlug });
      assert.equal(back.slug, oldSlug);
      assert.equal((await resolve().execute({ host: PLATFORM, slug: oldSlug }))?.redirectToSlug, null);

      await db.run(a.id, () => db.tx.update(schema.stores).set({ status: 'suspended' }).where(eq(schema.stores.id, store.id)));
      assert.equal(await resolve().execute({ host: PLATFORM, slug: oldSlug }), null);
      assert.equal(await resolve().execute({ host: PLATFORM, slug: 'does-not-exist' }), null);
    });

    it('exposes nothing to unscoped queries', async () => {
      await createStore((await createTenant('Hidden Co')).id);
      for (const table of ['store_domains', 'store_slugs', 'stores', 'payments', 'webhook_events', 'store_products', 'checkout_requests', 'orders']) {
        const { rows } = await pool.query(`select count(*)::int as n from ${table}`);
        assert.equal(rows[0].n, 0, `${table} must be empty without any scope`);
      }
    });
  });

  describe('public storefront', () => {
    class StubGateway implements PaymentGateway {
      calls = 0;
      failWith: Error | null = null;
      async createPaymentLink() {
        this.calls += 1;
        if (this.failWith) throw this.failWith;
        return { providerLinkId: `pl_${this.calls}`, url: `https://checkout.test/${this.calls}` };
      }
      async getOrder(): Promise<ProviderOrder> {
        throw new Error('not used');
      }
      refundCharge(): Promise<never> {
        return Promise.reject(new Error('not used'));
      }
    }

    async function setup(options: { credentials?: boolean } = {}) {
      const gateway = new StubGateway();
      const tenant = await createTenant('Shop Co');
      const store = await createStore(tenant.id);
      const catalogRepo = new DrizzleStoreCatalogRepository(db);
      const publish = new PublishStoreProduct(db, catalogRepo);
      const phone = await createProduct(tenant.id, { wholesalePriceCents: 8_000 });
      const cable = await new CreateProduct(db, new DrizzleProductRepository(db)).execute(tenant.id, {
        sku: `CAB-${randomUUID().slice(0, 6)}`, name: 'Cabo USB', retailPriceCents: 2_550, imageUrls: ['https://cdn.example.com/cabo.jpg'],
      });
      const unpublished = await createProduct(tenant.id);
      const hidden = await createProduct(tenant.id);
      await publish.execute(tenant.id, store.id, phone.id, { priceCents: 9_000, position: 1 });
      await publish.execute(tenant.id, store.id, cable.id, { position: 2 });
      await publish.execute(tenant.id, store.id, hidden.id, { visible: false });

      const credentialsRepo = new DrizzleGatewayCredentialRepository(db);
      if (options.credentials !== false) {
        await new SaveGatewayCredentials(db, credentialsRepo, vault).execute(tenant.id, store.id, 'pagarme', { secretKey: 'sk_test_storefront0123456789' });
      }
      const createLink = new CreatePaymentLink(db, orders(), credentialsRepo, new DrizzlePaymentRepository(db), gateway, vault);
      const locator = new StoreLocator(db, new DrizzleStorefrontDirectory(db));
      const access = new DrizzleOrderAccessRepository(db);
      const checkout = new StorefrontCheckout(db, locator, catalogRepo, new DrizzleCustomerRepository(db), orders(), access, vault, createLink);
      const orderAccess = new OrderAccess(db, access);
      const getOrder = new GetPublicOrder(db, orderAccess, orders(), new DrizzleStoreRepository(db), new DrizzlePaymentRepository(db), new DrizzleShipmentEventRepository(db));
      const buyer = { name: 'Maria Compradora', phone: '+55 45 99999-1111', email: 'maria@example.com' };
      return { gateway, tenant, store, phone, cable, unpublished, hidden, catalogRepo, locator, checkout, orderAccess, getOrder, access, createLink, buyer };
    }

    it('lists only published, visible and active products at the store price', async () => {
      const ctx = await setup();
      const publicPage = await new ListPublicProducts(db, ctx.locator, ctx.catalogRepo).execute(ctx.store.slug);
      const list = publicPage.items;
      assert.equal(publicPage.total, 2, 'total counts every published product');
      assert.deepEqual(list.map((product) => [product.id, product.priceCents]), [[ctx.phone.id, 9_000], [ctx.cable.id, 2_550]]);
      assert.deepEqual(list[1]!.imageUrls, ['https://cdn.example.com/cabo.jpg']);
      assert.ok(!JSON.stringify(list).includes(ctx.tenant.id), 'no internal ids in public data');

      const searched = await new ListPublicProducts(db, ctx.locator, ctx.catalogRepo).execute(ctx.store.slug, { search: 'cabo' });
      assert.deepEqual(searched.items.map((p) => p.id), [ctx.cable.id]);
      assert.equal(searched.total, 1);
      assert.equal((await new ListPublicProducts(db, ctx.locator, ctx.catalogRepo).execute(ctx.store.slug, { search: '%' })).items.length, 0, 'wildcards are escaped');
      const paged = await new ListPublicProducts(db, ctx.locator, ctx.catalogRepo).execute(ctx.store.slug, { limit: 1, offset: 1 });
      assert.equal(paged.items[0]!.id, ctx.cable.id);
      assert.equal(paged.total, 2, 'total ignores limit and offset');
      assert.deepEqual([list[0]!.brand, list[0]!.tags], [null, []], 'products without brand or tags expose null and []');

      const getProduct = new GetPublicProduct(db, ctx.locator, ctx.catalogRepo);
      assert.equal((await getProduct.execute(ctx.store.slug, ctx.phone.id)).priceCents, 9_000);
      await assert.rejects(getProduct.execute(ctx.store.slug, ctx.unpublished.id), NotFoundError);
      await assert.rejects(getProduct.execute(ctx.store.slug, ctx.hidden.id), NotFoundError);
      await assert.rejects(getProduct.execute(ctx.store.slug, 'not-a-uuid'), NotFoundError);

      await new UnpublishStoreProduct(db, ctx.catalogRepo).execute(ctx.tenant.id, ctx.store.id, ctx.cable.id);
      await assert.rejects(new UnpublishStoreProduct(db, ctx.catalogRepo).execute(ctx.tenant.id, ctx.store.id, ctx.cable.id), NotFoundError);
      assert.equal((await new ListStoreProducts(db, ctx.catalogRepo).execute(ctx.tenant.id, ctx.store.id)).length, 2);
      await assert.rejects(new PublishStoreProduct(db, ctx.catalogRepo).execute(ctx.tenant.id, ctx.store.id, randomUUID(), {}), NotFoundError);
    });

    it('filters the public catalog by brand and tags, and lists the facets of published products only', async () => {
      const ctx = await setup();
      const products = new DrizzleProductRepository(db);
      await new UpdateProduct(db, products).execute(ctx.tenant.id, ctx.phone.id, { brand: 'Dior', tags: ['masculino'] });
      await new UpdateProduct(db, products).execute(ctx.tenant.id, ctx.cable.id, { brand: 'DIOR', tags: ['masculino', 'presente'] });
      await new UpdateProduct(db, products).execute(ctx.tenant.id, ctx.hidden.id, { brand: 'Secreta', tags: ['oculta'] });
      await new UpdateProduct(db, products).execute(ctx.tenant.id, ctx.unpublished.id, { brand: 'Fora', tags: ['fora'] });
      const list = (page: Parameters<ListPublicProducts['execute']>[1]) => new ListPublicProducts(db, ctx.locator, ctx.catalogRepo).execute(ctx.store.slug, page);

      const dior = await list({ brand: 'dior' });
      assert.deepEqual([dior.items.map((p) => p.id), dior.total], [[ctx.phone.id, ctx.cable.id], 2]);
      assert.deepEqual([dior.items[1]!.brand, dior.items[1]!.tags], ['DIOR', ['masculino', 'presente']]);
      assert.deepEqual((await list({ tag: ['masculino', 'presente'] })).items.map((p) => p.id), [ctx.cable.id]);
      assert.deepEqual((await list({ search: 'dio' })).items.map((p) => p.id), [ctx.phone.id, ctx.cable.id], 'q matches the brand too');
      assert.equal((await list({ brand: 'Secreta' })).total, 0, 'hidden products stay hidden');
      await assert.rejects(list({ tag: ['a', 'b', 'c', 'd', 'e', 'f'] }), ValidationError);

      const facets = await new GetPublicFacets(db, ctx.locator, ctx.catalogRepo).execute(ctx.store.slug);
      assert.deepEqual(facets.brands.map((brand) => [brand.name.toLowerCase(), brand.productCount]), [['dior', 2]]);
      assert.deepEqual(facets.tags, [{ name: 'masculino', productCount: 2 }, { name: 'presente', productCount: 1 }]);
      await assert.rejects(new GetPublicFacets(db, ctx.locator, ctx.catalogRepo).execute('no-such-store'), NotFoundError);
    });

    it('quotes carts from the store catalog only', async () => {
      const ctx = await setup();
      const quote = await new QuoteCart(db, ctx.locator, ctx.catalogRepo).execute(ctx.store.slug, [
        { productId: ctx.phone.id, quantity: 2 }, { productId: ctx.cable.id, quantity: 4 },
      ]);
      assert.equal(quote.totalCents, 2 * 9_000 + 4 * 2_550);
      await assert.rejects(new QuoteCart(db, ctx.locator, ctx.catalogRepo).execute(ctx.store.slug, [{ productId: ctx.unpublished.id, quantity: 1 }]), ValidationError);
      await assert.rejects(new QuoteCart(db, ctx.locator, ctx.catalogRepo).execute('no-such-store', [{ productId: ctx.phone.id, quantity: 1 }]), NotFoundError);
    });

    it('checks out: server-side prices, a payment link, and a token to follow the order', async () => {
      const ctx = await setup();
      const result = await ctx.checkout.execute(ctx.store.slug, {
        items: [{ productId: ctx.phone.id, quantity: 3, unitPriceCents: 1 }, { productId: ctx.cable.id, quantity: 1 }],
        customer: ctx.buyer,
        notes: 'Entregar na portaria',
      });
      assert.equal(result.totalCents, 3 * 9_000 + 2_550, 'prices come from the store, never from the buyer');
      assert.equal(result.status, 'pending_payment');
      assert.equal(result.checkoutUrl, 'https://checkout.test/1');
      assert.equal(result.paymentIssue, null);
      assert.equal(result.token.length, 43);

      const view = await ctx.getOrder.execute(result.token);
      assert.equal(view.reference, result.reference);
      assert.equal(view.store.slug, ctx.store.slug);
      assert.deepEqual(view.payment, { status: 'pending', checkoutUrl: 'https://checkout.test/1' });
      const json = JSON.stringify(view);
      assert.ok(!json.includes('Entregar na portaria') && !json.includes('99999') && !json.includes(ctx.tenant.id));

      const customers = await db.run(ctx.tenant.id, () => db.tx.select().from(schema.customers));
      assert.equal(customers.filter((customer) => customer.email === 'maria@example.com').length, 1);
    });

    it('reuses the buyer record, and never trusts public input to change it', async () => {
      const ctx = await setup();
      const first = await ctx.checkout.execute(ctx.store.slug, { items: [{ productId: ctx.cable.id, quantity: 1 }], customer: ctx.buyer });
      const second = await ctx.checkout.execute(ctx.store.slug, {
        items: [{ productId: ctx.cable.id, quantity: 1 }],
        customer: { name: 'Nome Diferente', phone: '(45) 99999 1111' },
      });
      assert.notEqual(first.token, second.token);
      const customers = await db.run(ctx.tenant.id, () => db.tx.select().from(schema.customers));
      assert.equal(customers.length, 1, 'same phone (different formatting) is the same buyer');
      assert.equal(customers[0]!.name, 'Maria Compradora');
    });

    it('is idempotent per key, even when the same request arrives concurrently', async () => {
      const ctx = await setup();
      const input = { items: [{ productId: ctx.cable.id, quantity: 2 }], customer: ctx.buyer, idempotencyKey: `key-${randomUUID()}` };
      const results = await Promise.all([ctx.checkout.execute(ctx.store.slug, input), ctx.checkout.execute(ctx.store.slug, input), ctx.checkout.execute(ctx.store.slug, input)]);
      assert.equal(new Set(results.map((result) => result.token)).size, 1, 'every retry returns the same order and token');
      assert.equal(new Set(results.map((result) => result.reference)).size, 1);
      assert.equal(ctx.gateway.calls, 1, 'one payment link');
      const stored = await db.run(ctx.tenant.id, () => db.tx.select().from(schema.orders));
      assert.equal(stored.length, 1);

      await assert.rejects(ctx.checkout.execute(ctx.store.slug, { ...input, idempotencyKey: 'short' }), ValidationError);
    });

    it('keeps the order when the payment provider is unavailable, and lets the buyer retry', async () => {
      const noCredentials = await setup({ credentials: false });
      const without = await noCredentials.checkout.execute(noCredentials.store.slug, { items: [{ productId: noCredentials.cable.id, quantity: 1 }], customer: noCredentials.buyer });
      assert.equal(without.paymentIssue, 'not_available');
      assert.equal(without.checkoutUrl, null);
      assert.equal((await noCredentials.getOrder.execute(without.token)).status, 'pending_payment');

      const ctx = await setup();
      ctx.gateway.failWith = new GatewayError('provider down');
      const failed = await ctx.checkout.execute(ctx.store.slug, { items: [{ productId: ctx.cable.id, quantity: 1 }], customer: ctx.buyer });
      assert.equal(failed.paymentIssue, 'gateway_error');
      assert.equal(failed.checkoutUrl, null);

      ctx.gateway.failWith = null;
      const retry = await new CreatePublicPaymentLink(ctx.orderAccess, ctx.createLink).execute(failed.token);
      assert.match(retry.checkoutUrl ?? '', /^https:\/\/checkout\.test\//);
    });

    it('validates checkout input', async () => {
      const ctx = await setup();
      const items = [{ productId: ctx.cable.id, quantity: 1 }];
      await assert.rejects(ctx.checkout.execute(ctx.store.slug, { items, customer: { name: 'Sem contato' } }), ValidationError);
      await assert.rejects(ctx.checkout.execute(ctx.store.slug, { items, customer: { name: 'X', email: 'invalido' } }), ValidationError);
      await assert.rejects(ctx.checkout.execute(ctx.store.slug, { items: [], customer: ctx.buyer }), ValidationError);
      await assert.rejects(ctx.checkout.execute(ctx.store.slug, { items: [{ productId: ctx.unpublished.id, quantity: 1 }], customer: ctx.buyer }), ValidationError);
      await assert.rejects(ctx.checkout.execute('admin', { items, customer: ctx.buyer }), NotFoundError);
      const stored = await db.run(ctx.tenant.id, () => db.tx.select().from(schema.orders));
      assert.equal(stored.length, 0, 'rejected checkouts leave nothing behind');
    });

    it('lets customers follow shipments through their token, and staff rotate it', async () => {
      const ctx = await setup();
      const placed = await ctx.checkout.execute(ctx.store.slug, { items: [{ productId: ctx.phone.id, quantity: 4 }], customer: ctx.buyer });
      const { orderId } = await ctx.orderAccess.resolve(placed.token);

      await new MarkOrderPaid(db, orders()).execute(ctx.tenant.id, orderId);
      const full = await new GetOrder(db, orders()).execute(ctx.tenant.id, orderId);
      const registry = new CarrierRegistry();
      const timeline = new DrizzleShipmentEventRepository(db);
      const shipment = await new AddShipment(db, orders(), undefined, registry, timeline).execute(ctx.tenant.id, orderId, {
        items: [{ orderItemId: full.items[0]!.id, quantity: 4 }], carrier: 'Correios', trackingCode: 'AB123456789BR', estimatedDeliveryDate: '2026-12-24',
      });
      await new UpdateShipment(db, orders(), undefined, undefined, registry, timeline).execute(ctx.tenant.id, orderId, shipment.id, { status: 'posted' });

      const view = await ctx.getOrder.execute(placed.token);
      assert.equal(view.status, 'in_fulfillment');
      assert.deepEqual(view.shipments.map(({ events, ...rest }) => ({ ...rest, events: events.map((event) => [event.status, event.description]) })), [{
        status: 'posted', carrier: 'Correios', trackingCode: 'AB123456789BR', estimatedDeliveryDate: '2026-12-24',
        trackingUrl: 'https://rastreamento.correios.com.br/app/index.php?objetos=AB123456789BR',
        items: [{ description: 'Produto', quantity: 4 }],
        events: [['posted', 'Objeto postado'], ['pending', 'Remessa criada']],
      }]);
      assert.equal(view.payment?.checkoutUrl, null, 'a paid order exposes no payment link');

      const rotated = await new CreateOrderShareLink(db, orders(), ctx.access).execute(ctx.tenant.id, orderId);
      await assert.rejects(ctx.getOrder.execute(placed.token), NotFoundError, 'the previous link stops working');
      assert.equal((await ctx.getOrder.execute(rotated.token)).status, 'in_fulfillment');
      await assert.rejects(new CreateOrderShareLink(db, orders(), ctx.access).execute(ctx.tenant.id, randomUUID()), NotFoundError);

      for (const bad of ['', 'x', 'A'.repeat(43), `${rotated.token}x`, null]) await assert.rejects(ctx.getOrder.execute(bad), NotFoundError);
    });

    it('does not let one tenant reach another tenant\'s catalog or orders', async () => {
      const [a, b] = await Promise.all([setup(), setup()]);
      await assert.rejects(new QuoteCart(db, b.locator, b.catalogRepo).execute(b.store.slug, [{ productId: a.cable.id, quantity: 1 }]), ValidationError);
      await assert.rejects(a.checkout.execute(a.store.slug, { items: [{ productId: b.cable.id, quantity: 1 }], customer: a.buyer }), ValidationError);
      await assert.rejects(new PublishStoreProduct(db, a.catalogRepo).execute(a.tenant.id, a.store.id, b.cable.id, {}), NotFoundError, 'cannot publish another tenant\'s product');
      await assert.rejects(new PublishStoreProduct(db, a.catalogRepo).execute(a.tenant.id, b.store.id, a.cable.id, {}), NotFoundError, 'cannot publish into another tenant\'s store');
    });
  });

  describe('WhatsApp agents', () => {
    class FakeWhatsApp implements MessagingGateway {
      created: CreateInstanceRequest[] = [];
      sent: { instanceName: string; phone: string; text: string }[] = [];
      deleted: string[] = [];
      failCreate = false;
      async createInstance(request: CreateInstanceRequest) {
        if (this.failCreate) throw new GatewayError('gateway down');
        this.created.push(request);
        return { qrBase64: 'data:image/png;base64,QR', pairingCode: 'PAIR1234' };
      }
      async connect() {
        return { qrBase64: 'data:image/png;base64,QR2', pairingCode: null };
      }
      async getState() {
        return 'connecting' as const;
      }
      async sendText(instanceName: string, phone: string, text: string) {
        this.sent.push({ instanceName, phone, text });
        return { providerMessageId: `out-${this.sent.length}` };
      }
      async sendImage(instanceName: string, phone: string, url: string, caption: string | null) {
        this.sent.push({ instanceName, phone, text: `[image] ${url}${caption ? ` ${caption}` : ''}` });
        return { providerMessageId: `out-${this.sent.length}` };
      }
      async deleteInstance(instanceName: string) {
        this.deleted.push(instanceName);
      }
    }

    class ScriptedLlm {
      requests: LlmRequest[] = [];
      private script: ((request: LlmRequest) => LlmResponse | Promise<LlmResponse>)[] = [];
      enqueue(...steps: ((request: LlmRequest) => LlmResponse | Promise<LlmResponse>)[]) {
        this.script.push(...steps);
      }
      async complete(request: LlmRequest): Promise<LlmResponse> {
        this.requests.push(request);
        const step = this.script.shift();
        if (!step) throw new Error('unexpected LLM call');
        return step(request);
      }
    }

    const say = (text: string) => (_request?: LlmRequest): LlmResponse => ({ text, toolCalls: [] });
    const callTool = (name: string, args: unknown, id = `call_${randomUUID().slice(0, 6)}`) => (_request?: LlmRequest): LlmResponse => ({
      text: null,
      toolCalls: [{ id, name, arguments: JSON.stringify(args) }],
    });

    async function setup(options: { tools?: string[]; withAgent?: boolean; debounceMs?: number } = {}) {
      const whatsapp = new FakeWhatsApp();
      const llm = new ScriptedLlm();
      const errors: unknown[] = [];
      const queue = new DrizzleAiJobQueue(db, { debounceMs: options.debounceMs ?? 0, maxAttempts: 5 });
      const phoneGateway = new StubPaymentGateway();

      const tenant = await createTenant('Agent Co');
      const store = await createStore(tenant.id);
      const cable = await new CreateProduct(db, new DrizzleProductRepository(db)).execute(tenant.id, {
        sku: `CAB-${randomUUID().slice(0, 6)}`, name: 'Cabo USB', description: 'Cabo reforçado', retailPriceCents: 2_550,
      });
      const outsider = await createProduct(tenant.id); // never published
      const catalogRepo = new DrizzleStoreCatalogRepository(db);
      await new PublishStoreProduct(db, catalogRepo).execute(tenant.id, store.id, cable.id, {});

      const credentials = new DrizzleGatewayCredentialRepository(db);
      await new SaveGatewayCredentials(db, credentials, vault).execute(tenant.id, store.id, 'pagarme', { secretKey: 'sk_test_assistant0123456789' });
      const createLink = new CreatePaymentLink(db, orders(), credentials, new DrizzlePaymentRepository(db), phoneGateway, vault);
      const locator = new StoreLocator(db, new DrizzleStorefrontDirectory(db));
      const checkout = new StorefrontCheckout(db, locator, catalogRepo, new DrizzleCustomerRepository(db), orders(), new DrizzleOrderAccessRepository(db), vault, createLink);

      const agents = new DrizzleAgentRepository(db);
      const channels = new DrizzleChannelRepository(db);
      const conversations = new DrizzleConversationRepository(db);
      const orderRequests = new DrizzleOrderRequestRepository(db);
      const customers = new DrizzleCustomerRepository(db);
      const stores = new DrizzleStoreRepository(db);

      const agent = options.withAgent === false ? null : await new CreateAgent(db, agents).execute(tenant.id, {
        name: 'Sofia', systemPrompt: 'Seja simpática e objetiva.', enabledTools: options.tools,
      });
      const created = await new CreateChannel(db, channels, whatsapp, 'https://api.example.com').execute(tenant.id, {
        storeId: store.id, name: 'Vendas', integration: 'baileys', agentId: agent?.id,
      });
      const secret = whatsapp.created[0]!.webhookSecret;

      const logs: string[] = [];
      const mail = new FakeMail();
      const alerts = new EmailStaffAlerts(db, memberships(), mail, 'https://app.example.com', (m) => logs.push(m));
      const turn = new RunAgentTurn({
        runner: db, agents, channels, conversations, stores, gateway: whatsapp, llm, alerts, log: (message) => logs.push(message),
        toolbox: (ctx, enabled) =>
          new AgentToolbox({ runner: db, catalog: catalogRepo, checkout, customers, orders: orders(), orderRequests, conversations, alerts, log: (m) => logs.push(m) }, ctx, enabled),
      });
      const webhook = new HandleEvolutionWebhook(db, channels, agents, conversations, queue);
      // Only this test's tenant: other tests share the database and have their own scripted models
      const worker = new AiJobWorker({
        runner: db,
        jobs: new DrizzleAiJobRepository(db),
        runTurn: (tenantId, id) => turn.execute(tenantId, id),
        alerts,
        log: (message, error) => {
          logs.push(message);
          if (error !== undefined) errors.push(error);
        },
        workerId: `test-${randomUUID().slice(0, 8)}`,
        concurrency: 2,
        pollMs: 10,
        lockTimeoutMs: 300_000,
        backoffBaseMs: 60_000,
        backoffMaxMs: 600_000,
        onlyTenantIds: [tenant.id],
      });

      const inbound = (phone: string, text: string | null, id = `in-${randomUUID()}`) => ({
        event: 'messages.upsert',
        instance: created.channel.instanceName,
        data: {
          key: { remoteJid: `${phone}@s.whatsapp.net`, fromMe: false, id },
          pushName: 'Maria',
          message: text === null ? { audioMessage: { seconds: 4 } } : { conversation: text },
        },
      });
      const deliver = async (payload: unknown, secretToUse = secret) => {
        const outcome = await webhook.execute({ channelId: created.channel.id, secret: secretToUse, payload });
        await worker.runOnce();
        return outcome;
      };
      const conversationOf = async (phone: string) =>
        (await db.run(tenant.id, () => db.tx.select().from(schema.conversations))).find((row) => row.contactPhone === phone);
      const messagesOf = async (conversationId: string) =>
        db.run(tenant.id, () => db.tx.select().from(schema.messages).where(eq(schema.messages.conversationId, conversationId)));

      return {
        whatsapp, mail, llm, errors, queue, worker, logs, tenant, store, cable, outsider, agent, created, secret, agents, channels, conversations, orderRequests, customers,
        webhook, deliver, inbound, conversationOf, messagesOf, turn, catalogRepo, checkout, phoneGateway,
      };
    }

    class StubPaymentGateway implements PaymentGateway {
      calls = 0;
      async createPaymentLink() {
        this.calls += 1;
        return { providerLinkId: `pl_${this.calls}`, url: `https://checkout.test/agent-${this.calls}` };
      }
      async getOrder(): Promise<ProviderOrder> {
        throw new Error('not used');
      }
      refundCharge(): Promise<never> {
        return Promise.reject(new Error('not used'));
      }
    }

    const PHONE = '5545999990001';

    it('connects a channel: the instance gets our webhook, the secret is never stored in clear', async () => {
      const ctx = await setup();
      const request = ctx.whatsapp.created[0]!;
      assert.equal(request.webhookUrl, `https://api.example.com/webhooks/evolution/${ctx.created.channel.id}`);
      assert.equal(request.integration, 'baileys');
      assert.match(request.instanceName, /^ch-[a-f0-9]{24}$/);
      assert.ok(request.webhookSecret.length >= 40);
      assert.ok(!('webhookSecretHash' in ctx.created.channel), 'the view never exposes the hash');
      const row = await db.run(ctx.tenant.id, async () => (await db.tx.select().from(schema.channels))[0]!);
      assert.notEqual(row.webhookSecretHash, request.webhookSecret);
      assert.equal(row.agentId, ctx.agent!.id);
      assert.equal(ctx.created.qrBase64, 'data:image/png;base64,QR');

      const connect = await new ConnectChannel(db, ctx.channels, ctx.whatsapp).execute(ctx.tenant.id, ctx.created.channel.id);
      assert.deepEqual(connect, { status: 'connecting', qrBase64: 'data:image/png;base64,QR2', pairingCode: null });
    });

    it('stores nothing when the gateway rejects the instance, and requires a public URL', async () => {
      const ctx = await setup();
      ctx.whatsapp.failCreate = true;
      const channels = new DrizzleChannelRepository(db);
      await assert.rejects(
        new CreateChannel(db, channels, ctx.whatsapp, 'https://api.example.com').execute(ctx.tenant.id, { storeId: ctx.store.id, name: 'Falha', integration: 'baileys' }),
        GatewayError,
      );
      assert.equal((await db.run(ctx.tenant.id, () => db.tx.select().from(schema.channels))).length, 1, 'only the original channel');
      await assert.rejects(new CreateChannel(db, channels, ctx.whatsapp, null).execute(ctx.tenant.id, { storeId: ctx.store.id, name: 'X', integration: 'baileys' }), BusinessRuleError);
      await assert.rejects(new CreateChannel(db, channels, ctx.whatsapp, 'https://x').execute(ctx.tenant.id, { storeId: ctx.store.id, name: 'X', integration: 'cloud' }), ValidationError);
      await assert.rejects(new CreateChannel(db, channels, ctx.whatsapp, 'https://x').execute(ctx.tenant.id, { storeId: randomUUID(), name: 'X', integration: 'baileys' }), NotFoundError);
    });

    it('keeps the instance token of a gatekeeper sealed, bound to its channel, and uses it to connect', async () => {
      const ctx = await setup();
      const tokens = new VaultInstanceTokens(vault);
      const channels = new DrizzleChannelRepository(db);
      const seen: Array<string | null | undefined> = [];
      const gateway: MessagingGateway = {
        createInstance: async () => ({ qrBase64: null, pairingCode: null, instanceToken: 'inst-token-123' }),
        connect: async (_name, token) => (seen.push(token), { qrBase64: 'QR', pairingCode: null }),
        getState: async (_name, token) => (seen.push(token), 'connecting' as const),
        sendText: async () => ({ providerMessageId: null }),
        sendImage: async () => ({ providerMessageId: null }),
        deleteInstance: async () => undefined,
      };

      const { channel } = await new CreateChannel(db, channels, gateway, 'https://api.example.com', undefined, undefined, null, tokens, 'ponteguai-').execute(ctx.tenant.id, {
        storeId: ctx.store.id,
        name: 'Compartilhado',
        integration: 'baileys',
      });

      const row = await db.run(ctx.tenant.id, () => channels.findById(channel.id));
      assert.match(row!.instanceName, /^ponteguai-[a-f0-9]{24}$/);
      assert.match(row!.instanceTokenCiphertext ?? '', /^v1\./);
      assert.ok(!row!.instanceTokenCiphertext!.includes('inst-token-123'));
      assert.equal(await tokens.open(row!), 'inst-token-123');
      await assert.rejects(tokens.open({ ...row!, id: randomUUID() }), 'the ciphertext is bound to its channel');

      await new ConnectChannel(db, channels, gateway, undefined, tokens).execute(ctx.tenant.id, channel.id);
      assert.deepEqual(seen, ['inst-token-123', 'inst-token-123']);
    });

    it('authenticates webhooks per channel and ignores events that are not customer messages', async () => {
      const [a, b] = await Promise.all([setup(), setup()]);
      await assert.rejects(a.deliver(a.inbound(PHONE, 'oi'), 'wrong-secret'), UnauthenticatedError);
      await assert.rejects(a.deliver(a.inbound(PHONE, 'oi'), b.secret), UnauthenticatedError, 'another channel\'s secret is useless');
      await assert.rejects(a.webhook.execute({ channelId: randomUUID(), secret: a.secret, payload: {} }), UnauthenticatedError);
      assert.equal(await a.conversationOf(PHONE), undefined);

      for (const payload of [
        { event: 'messages.upsert', data: { key: { remoteJid: `${PHONE}@s.whatsapp.net`, fromMe: true, id: 'x1' }, message: { conversation: 'meu' } } },
        { event: 'messages.upsert', data: { key: { remoteJid: '120363@g.us', fromMe: false, id: 'x2' }, message: { conversation: 'grupo' } } },
        { event: 'presence.update', data: {} },
      ]) {
        assert.equal((await a.deliver(payload)).handled, false);
      }
      assert.equal(await a.conversationOf(PHONE), undefined);
      assert.equal(a.llm.requests.length, 0);
    });

    it('answers a customer through the agent, using the platform rules plus the store instructions', async () => {
      const ctx = await setup();
      ctx.llm.enqueue(say('Olá! Como posso ajudar?'));
      assert.deepEqual(await ctx.deliver(ctx.inbound(PHONE, 'Oi, boa tarde')), { handled: true });

      assert.deepEqual(ctx.whatsapp.sent, [{ instanceName: ctx.created.channel.instanceName, phone: PHONE, text: 'Olá! Como posso ajudar?' }]);
      const conversation = (await ctx.conversationOf(PHONE))!;
      assert.equal(conversation.status, 'ai');
      assert.equal(conversation.contactName, 'Maria');
      const messages = await ctx.messagesOf(conversation.id);
      assert.deepEqual(messages.map((m) => [m.direction, m.sender, m.body]).sort(), [['in', 'contact', 'Oi, boa tarde'], ['out', 'agent', 'Olá! Como posso ajudar?']]);

      const request = ctx.llm.requests[0]!;
      assert.equal(request.messages[0]!.role, 'system');
      assert.match(request.messages[0]!.content, /Seja simpática e objetiva/);
      assert.match(request.messages[0]!.content, /Agent Co|Loja/);
      assert.deepEqual(request.messages.slice(1), [{ role: 'user', content: 'Oi, boa tarde' }]);
      assert.equal(request.tools.length, toolSpecs(AGENT_TOOLS).length, 'every tool of the agent (and the ones bundled with it) is offered to the model');
    });

    it('is idempotent against redelivered webhooks', async () => {
      const ctx = await setup();
      ctx.llm.enqueue(say('Resposta única'));
      const payload = ctx.inbound(PHONE, 'oi', 'dup-1');
      assert.equal((await ctx.deliver(payload)).handled, true);
      assert.deepEqual(await ctx.deliver(payload), { handled: false, reason: 'duplicate' });
      assert.equal(ctx.whatsapp.sent.length, 1);
      assert.equal(ctx.llm.requests.length, 1);
    });

    it('coalesces a burst of messages into one reply with the whole context', async () => {
      const ctx = await setup({ debounceMs: 400 });
      ctx.llm.enqueue(say('Entendi tudo!'));
      const webhook = (text: string) => ctx.webhook.execute({ channelId: ctx.created.channel.id, secret: ctx.secret, payload: ctx.inbound(PHONE, text) });
      await webhook('Oi');
      await webhook('Queria saber');
      await webhook('o preço do cabo');
      assert.equal(await ctx.worker.runOnce(), 0, 'the job is held back while the customer keeps writing');
      await new Promise((resolve) => setTimeout(resolve, 450));
      assert.equal(await ctx.worker.runOnce(), 1);
      assert.equal(ctx.llm.requests.length, 1);
      assert.deepEqual(ctx.llm.requests[0]!.messages.slice(1).map((m) => m.content), ['Oi', 'Queria saber', 'o preço do cabo']);
      assert.equal(ctx.whatsapp.sent.length, 1);
    });

    it('lets the agent search the catalog, create an order and share the payment link', async () => {
      const ctx = await setup();
      ctx.llm.enqueue(
        callTool('search_catalog', { query: 'cabo' }, 'c1'),
        (request) => {
          const result = JSON.parse((request.messages.at(-1) as { content: string }).content);
          assert.deepEqual(result.products.map((p: any) => p.name), ['Cabo USB']);
          assert.match(result.products[0].price, /25,50/);
          return callTool('create_order', { items: [{ productId: result.products[0].productId, quantity: 4 }] }, 'c2')(request);
        },
        (request) => {
          const result = JSON.parse((request.messages.at(-1) as { content: string }).content);
          assert.equal(result.paymentLink, 'https://checkout.test/agent-1');
          assert.match(result.total, /102,00/);
          return say(`Pedido ${result.orderReference} criado! Pague aqui: ${result.paymentLink}`)(request);
        },
      );
      await ctx.deliver(ctx.inbound(PHONE, 'Quero 4 cabos USB'));

      assert.match(ctx.whatsapp.sent[0]!.text, /https:\/\/checkout\.test\/agent-1/);
      const placed = await db.run(ctx.tenant.id, () => db.tx.select().from(schema.orders));
      assert.equal(placed.length, 1);
      assert.equal(placed[0]!.totalCents, 4 * 2_550);
      assert.equal(placed[0]!.status, 'pending_payment');
      const buyer = await db.run(ctx.tenant.id, () => db.tx.select().from(schema.customers));
      assert.equal(buyer.length, 1);
      assert.equal(buyer[0]!.phone, PHONE);
      assert.deepEqual(ctx.errors, []);
    });

    it('never creates two orders when the model repeats create_order in a short window', async () => {
      const ctx = await setup();
      const order = { items: [{ productId: ctx.cable.id, quantity: 1 }] };
      ctx.llm.enqueue(callTool('create_order', order, 'a'), callTool('create_order', order, 'b'), say('Pronto!'));
      await ctx.deliver(ctx.inbound(PHONE, 'Quero 1 cabo'));
      assert.equal((await db.run(ctx.tenant.id, () => db.tx.select().from(schema.orders))).length, 1);
    });

    it('keeps the model inside its sandbox: unknown products, disabled tools, bad arguments and other tenants', async () => {
      const ctx = await setup({ tools: ['search_catalog'] });
      const other = await setup();
      const results: Record<string, any> = {};
      const run = async (name: string, args: unknown) => {
        ctx.llm.enqueue(callTool(name, args, `id_${name}`), (request) => {
          results[name] = JSON.parse((request.messages.at(-1) as { content: string }).content);
          return say('ok')(request);
        });
        await ctx.deliver(ctx.inbound(PHONE, `teste ${name}`));
      };

      await run('create_order', { items: [{ productId: ctx.cable.id, quantity: 1 }] });
      assert.match(results.create_order.error, /not available/, 'a tool the agent does not have');
      await run('drop_tables', {});
      assert.match(results.drop_tables.error, /not available/);
      await run('search_catalog', { limit: 9_999 });
      assert.equal(results.search_catalog.error, 'invalid arguments');
      await run('search_catalog', { query: 'cabo' });
      assert.deepEqual(results.search_catalog.products.map((p: any) => p.name), ['Cabo USB']);

      const full = await setup();
      full.llm.enqueue(callTool('quote_cart', { items: [{ productId: other.cable.id, quantity: 1 }] }, 'x'), (request) => {
        results.foreign = JSON.parse((request.messages.at(-1) as { content: string }).content);
        return say('ok')(request);
      });
      await full.deliver(full.inbound(PHONE, 'cotação'));
      assert.match(results.foreign.error, /not available in this store/, 'another tenant\'s product is invisible');
      full.llm.enqueue(callTool('quote_cart', { items: [{ productId: full.outsider.id, quantity: 1 }] }, 'y'), (request) => {
        results.unpublished = JSON.parse((request.messages.at(-1) as { content: string }).content);
        return say('ok')(request);
      });
      await full.deliver(full.inbound(PHONE, 'outra cotação'));
      assert.match(results.unpublished.error, /not available in this store/, 'unpublished products cannot be sold');
      assert.equal((await db.run(full.tenant.id, () => db.tx.select().from(schema.orders))).length, 0);
    });

    it('answers order status only about the contact\'s own orders', async () => {
      const ctx = await setup();
      const PHONE_B = '5545999990002';
      // Maria orders; Joao asks about orders
      ctx.llm.enqueue(callTool('create_order', { items: [{ productId: ctx.cable.id, quantity: 2 }] }, 'o1'), say('Pedido criado'));
      await ctx.deliver(ctx.inbound(PHONE, 'quero 2 cabos'));

      let seen: any;
      ctx.llm.enqueue(callTool('get_order_status', {}, 's1'), (request) => {
        seen = JSON.parse((request.messages.at(-1) as { content: string }).content);
        return say('Você ainda não tem pedidos.')(request);
      });
      await ctx.deliver(ctx.inbound(PHONE_B, 'cadê meu pedido?'));
      assert.deepEqual(seen.orders, [], 'another customer\'s orders must not be visible');

      let own: any;
      ctx.llm.enqueue(callTool('get_order_status', {}, 's2'), (request) => {
        own = JSON.parse((request.messages.at(-1) as { content: string }).content);
        return say('Seu pedido está aguardando pagamento.')(request);
      });
      await ctx.deliver(ctx.inbound(PHONE, 'e meu pedido?'));
      assert.equal(own.orders.length, 1);
      assert.equal(own.orders[0].status, 'pending_payment');
    });

    it('hands over to a person: the closing message is delivered and the agent goes quiet', async () => {
      const ctx = await setup();
      ctx.llm.enqueue(callTool('handoff_to_human', { reason: 'reembolso' }, 'h1'), say('Vou chamar um atendente para você.'));
      await ctx.deliver(ctx.inbound(PHONE, 'Quero meu dinheiro de volta'));
      assert.deepEqual(ctx.whatsapp.sent.map((m) => m.text), ['Vou chamar um atendente para você.']);
      assert.equal((await ctx.conversationOf(PHONE))!.status, 'human');

      await ctx.deliver(ctx.inbound(PHONE, 'alguém aí?'));
      assert.equal(ctx.llm.requests.length, 2, 'no AI turn while a human owns the conversation');
      assert.equal(ctx.whatsapp.sent.length, 1);
    });

    it('lets staff take over and hand the conversation back to the agent', async () => {
      const ctx = await setup();
      ctx.llm.enqueue(say('Olá!'));
      await ctx.deliver(ctx.inbound(PHONE, 'oi'));
      const conversation = (await ctx.conversationOf(PHONE))!;

      const staff = new SendStaffMessage(db, ctx.conversations, ctx.channels, ctx.whatsapp);
      await staff.execute(ctx.tenant.id, conversation.id, 'Aqui é o João, vou resolver.');
      assert.equal((await ctx.conversationOf(PHONE))!.status, 'human');
      assert.equal(ctx.whatsapp.sent.at(-1)!.text, 'Aqui é o João, vou resolver.');
      await assert.rejects(staff.execute(ctx.tenant.id, conversation.id, '   '), ValidationError);
      await assert.rejects(staff.execute(ctx.tenant.id, randomUUID(), 'x'), NotFoundError);

      await ctx.deliver(ctx.inbound(PHONE, 'obrigado'));
      assert.equal(ctx.llm.requests.length, 1, 'the agent stays silent while a person is in charge');

      ctx.llm.enqueue(say('De nada! Precisa de mais alguma coisa?'));
      await new SetConversationStatus(db, ctx.conversations, ctx.queue).execute(ctx.tenant.id, conversation.id, 'ai');
      await ctx.worker.runOnce();
      assert.equal(ctx.whatsapp.sent.at(-1)!.text, 'De nada! Precisa de mais alguma coisa?', 'pending customer messages get answered on resume');
      await assert.rejects(new SetConversationStatus(db, ctx.conversations).execute(ctx.tenant.id, conversation.id, 'banana'), ValidationError);
    });

    it('drops the agent\'s reply if a person took the conversation over while the model was thinking', async () => {
      const ctx = await setup();
      const conversationsRepo = ctx.conversations;
      ctx.llm.enqueue(async (request) => {
        const conversation = (await ctx.conversationOf(PHONE))!;
        await db.run(ctx.tenant.id, () => conversationsRepo.setStatus(conversation.id, 'human'));
        return say('Resposta atrasada')(request);
      });
      await ctx.deliver(ctx.inbound(PHONE, 'oi'));
      assert.equal(ctx.whatsapp.sent.length, 0);
    });

    it('answers media with a fixed message and does not spend a model call', async () => {
      const ctx = await setup();
      await ctx.deliver(ctx.inbound(PHONE, null));
      assert.deepEqual(ctx.whatsapp.sent.map((m) => m.text), [MEDIA_REPLY]);
      assert.equal(ctx.llm.requests.length, 0);
    });

    it('stops the agent after too many replies in an hour and hands over to a person', async () => {
      const ctx = await setup();
      ctx.llm.enqueue(say('primeira'));
      await ctx.deliver(ctx.inbound(PHONE, 'oi'));
      const conversation = (await ctx.conversationOf(PHONE))!;
      await db.run(ctx.tenant.id, async () => {
        await db.tx.insert(schema.messages).values(
          Array.from({ length: 30 }, () => ({ tenantId: ctx.tenant.id, conversationId: conversation.id, direction: 'out', sender: 'agent', body: 'spam' })),
        );
      });
      const calls = ctx.llm.requests.length;
      await ctx.deliver(ctx.inbound(PHONE, 'mais uma'));
      assert.equal(ctx.llm.requests.length, calls, 'the model is not called again');
      assert.equal(ctx.whatsapp.sent.at(-1)!.text, HANDOFF_REPLY);
      assert.equal((await ctx.conversationOf(PHONE))!.status, 'human');
    });

    it('survives model failures without losing the customer message or crashing the webhook', async () => {
      const ctx = await setup();
      ctx.llm.enqueue(() => { throw new GatewayError('model down'); });
      assert.deepEqual(await ctx.deliver(ctx.inbound(PHONE, 'oi')), { handled: true });
      assert.equal(ctx.errors.length, 1);
      assert.equal(ctx.whatsapp.sent.length, 0);
      assert.equal((await ctx.messagesOf((await ctx.conversationOf(PHONE))!.id)).length, 1, 'the message is kept for staff');
      const [retry] = await db.run(ctx.tenant.id, () => db.tx.select().from(schema.aiJobs));
      assert.deepEqual([retry!.status, retry!.attempts], ['queued', 1], 'the failed turn waits for a retry instead of being lost');
      assert.match(retry!.lastError ?? '', /model down/);

      const loop = await setup();
      for (let i = 0; i < 5; i++) loop.llm.enqueue(callTool('search_catalog', { query: 'cabo' }, `l${i}`));
      await loop.deliver(loop.inbound(PHONE, 'oi'));
      assert.equal(loop.whatsapp.sent.at(-1)!.text, HANDOFF_REPLY, 'a model stuck calling tools is handed over');
    });

    it('does not answer when no agent is assigned or the agent is inactive', async () => {
      const ctx = await setup({ withAgent: false });
      assert.deepEqual(await ctx.deliver(ctx.inbound(PHONE, 'oi')), { handled: true });
      assert.equal(ctx.llm.requests.length, 0);
      assert.equal((await ctx.messagesOf((await ctx.conversationOf(PHONE))!.id)).length, 1);

      const inactive = await setup();
      await new UpdateAgent(db, inactive.agents).execute(inactive.tenant.id, inactive.agent!.id, { active: false });
      await inactive.deliver(inactive.inbound(PHONE, 'oi'));
      assert.equal(inactive.llm.requests.length, 0);
    });

    it('exports and erases the personal data of a customer (LGPD), keeping the orders anonymized', async () => {
      const ctx = await setup({ withAgent: false });
      const store = ctx.store;
      const customerRepo = new DrizzleCustomerRepository(db);
      const customer = await createCustomer(ctx.tenant.id);
      await new UpdateCustomer(db, customerRepo).execute(ctx.tenant.id, customer.id, { name: 'Maria Souza', phone: '+55 (45) 99999-0001', email: 'maria@example.com' });
      const other = await createCustomer(ctx.tenant.id);

      // Conversations with the customer's number (other formatting) and with somebody else
      await ctx.deliver(ctx.inbound(PHONE, 'Oi, sou a Maria'));
      await ctx.deliver(ctx.inbound('5545999990002', 'Outra pessoa'));
      await db.run(ctx.tenant.id, () =>
        db.tx.insert(schema.orderRequests).values({ tenantId: ctx.tenant.id, storeId: store.id, contactPhone: PHONE, contactName: 'Maria', items: [{ description: 'Capinha', quantity: 2 }], notes: 'urgente' }),
      );

      const address = { recipientName: 'Maria Souza', postalCode: '01310-100', street: 'Av. Paulista', number: '1000', complement: null, neighborhood: 'Bela Vista', city: 'São Paulo', state: 'sp' };
      const item = [{ description: 'Lote', quantity: 1, unitPriceCents: 1_000 }];
      const paid = await new CreateOrder(db, orders(), new DrizzleOrderingCatalog(db)).execute(ctx.tenant.id, { storeId: store.id, customerId: customer.id, items: item, shippingAddress: address, notes: 'Portão azul' });
      await new MarkOrderPaid(db, orders()).execute(ctx.tenant.id, paid.id);
      const detail = await new GetOrder(db, orders()).execute(ctx.tenant.id, paid.id);
      await new AddShipment(db, orders()).execute(ctx.tenant.id, paid.id, { items: [{ orderItemId: detail.items[0]!.id, quantity: 1 }], contactName: 'Maria Souza', contactPhone: '+55 45 99999-0001', notes: 'Deixar com o porteiro' });
      const othersOrder = await createOrder.run(ctx.tenant.id, { storeId: store.id, customerId: other.id, items: item, shippingAddress: address });

      const privacy = new DrizzleCustomerPrivacyRepository(db);
      const exporter = new ExportCustomerData(db, customerRepo, privacy);
      const eraser = new EraseCustomerData(db, customerRepo, privacy);

      const data = await exporter.execute(ctx.tenant.id, customer.id);
      assert.deepEqual([data.customer.name, data.customer.email], ['Maria Souza', 'maria@example.com']);
      assert.deepEqual(data.orders.map((order) => [order.id, order.notes, (order.shippingAddress as { city: string }).city]), [[paid.id, 'Portão azul', 'São Paulo']]);
      assert.equal(data.orders[0]!.shipments[0]!.contactPhone, '+55 45 99999-0001');
      assert.deepEqual(data.conversations.map((conversation) => conversation.messages.map((message) => message.text)), [['Oi, sou a Maria']], 'only the conversation with this number');
      assert.deepEqual(data.orderRequests.map((request) => request.notes), ['urgente']);

      await assert.rejects(eraser.execute(ctx.tenant.id, customer.id, 'Maria Souza'), BusinessRuleError, 'an order is still in progress');
      // Delivering the only shipment completes the order
      const shipment = (await new GetOrder(db, orders()).execute(ctx.tenant.id, paid.id)).shipments[0]!;
      const updateShipment = new UpdateShipment(db, orders());
      await updateShipment.execute(ctx.tenant.id, paid.id, shipment.id, { status: 'posted', carrier: 'Correios', trackingCode: 'BR123456789BR', force: true });
      await updateShipment.execute(ctx.tenant.id, paid.id, shipment.id, { status: 'delivered' });
      assert.equal((await new GetOrder(db, orders()).execute(ctx.tenant.id, paid.id)).status, 'completed');
      await assert.rejects(eraser.execute(ctx.tenant.id, customer.id, 'Maria'), ValidationError, 'the exact name is required');

      const result = await eraser.execute(ctx.tenant.id, customer.id, 'Maria Souza');
      assert.deepEqual(result.erased, { orders: 1, shipments: 1, orderRequests: 1, conversations: 1, messages: 1 });

      const after = await new GetCustomer(db, customerRepo).execute(ctx.tenant.id, customer.id);
      assert.deepEqual([after.name, after.phone, after.email, after.erasedAt !== null], ['Cliente removido', null, null, true]);
      const kept = await new GetOrder(db, orders()).execute(ctx.tenant.id, paid.id);
      assert.deepEqual([kept.totalCents, kept.shippingAddress, kept.notes], [1_000, null, null], 'the sale stays, the person goes');
      assert.deepEqual([kept.shipments[0]!.contactName, kept.shipments[0]!.contactPhone, kept.shipments[0]!.notes], [null, null, null]);
      assert.equal(await ctx.conversationOf(PHONE), undefined);
      assert.ok(await ctx.conversationOf('5545999990002'), "somebody else's conversation is untouched");
      const [request] = await db.run(ctx.tenant.id, () => db.tx.select().from(schema.orderRequests));
      assert.deepEqual([request!.contactName, request!.notes], [null, null]);
      assert.equal((await new GetOrder(db, orders()).execute(ctx.tenant.id, othersOrder.id)).shippingAddress?.city, 'São Paulo', "another customer's order is untouched");

      await assert.rejects(eraser.execute(ctx.tenant.id, customer.id, 'Cliente removido'), BusinessRuleError, 'only once');
      await assert.rejects(exporter.execute(ctx.tenant.id, customer.id), BusinessRuleError, 'nothing left to export');
      await assert.rejects(new UpdateCustomer(db, customerRepo).execute(ctx.tenant.id, customer.id, { name: 'Outra' }), BusinessRuleError, 'read-only');
      assert.equal(await db.run(ctx.tenant.id, () => customerRepo.findByContact({ email: 'maria@example.com', phone: '+55 45 99999-0001' })), null, 'not found by the old contact data');
    });

    it('turns custom requests into real orders only after staff price and approve them', async () => {
      const ctx = await setup();
      ctx.llm.enqueue(
        callTool('request_custom_order', { items: [{ description: 'Capinha rosa p/ iPhone 15', quantity: 3 }], notes: 'urgente' }, 'r1'),
        say('Registrei seu pedido; a equipe confirma o preço.'),
      );
      await ctx.deliver(ctx.inbound(PHONE, 'Vocês têm capinha rosa pro iPhone 15?'));

      const requests = new ListOrderRequests(db, ctx.orderRequests);
      const [pending] = (await requests.execute(ctx.tenant.id, { status: 'pending' })).items;
      assert.equal(pending!.contactPhone, PHONE);
      assert.deepEqual(pending!.items, [{ description: 'Capinha rosa p/ iPhone 15', quantity: 3 }]);
      assert.equal((await db.run(ctx.tenant.id, () => db.tx.select().from(schema.orders))).length, 0, 'nothing is sold before approval');

      const approve = new ApproveOrderRequest(db, ctx.orderRequests, ctx.customers, orders());
      await assert.rejects(approve.execute(ctx.tenant.id, pending!.id, { unitPricesCents: [] }), ValidationError);
      await assert.rejects(approve.execute(ctx.tenant.id, pending!.id, { unitPricesCents: [-5] }), ValidationError);
      const order = await approve.execute(ctx.tenant.id, pending!.id, { unitPricesCents: [4_990] });
      assert.equal(order.totalCents, 3 * 4_990);
      assert.equal(order.items[0]!.productId, null);
      assert.equal(order.status, 'pending_payment');
      const [origin] = await db.run(ctx.tenant.id, () => db.tx.select({ source: schema.orders.source, conversationId: schema.orders.conversationId }).from(schema.orders));
      assert.equal(origin!.source, 'quote');
      assert.equal(origin!.conversationId, (await ctx.conversationOf(PHONE))!.id, 'the order remembers the conversation that asked for it');
      await assert.rejects(approve.execute(ctx.tenant.id, pending!.id, { unitPricesCents: [4_990] }), BusinessRuleError, 'single approval');
      assert.equal((await requests.execute(ctx.tenant.id, { status: 'approved' })).items[0]!.orderId, order.id);

      ctx.llm.enqueue(callTool('request_custom_order', { items: [{ description: 'Item raro', quantity: 1 }] }, 'r2'), say('Ok'));
      await ctx.deliver(ctx.inbound(PHONE, 'e um item raro?'));
      const [second] = (await requests.execute(ctx.tenant.id, { status: 'pending' })).items;
      await new RejectOrderRequest(db, ctx.orderRequests).execute(ctx.tenant.id, second!.id);
      await assert.rejects(new RejectOrderRequest(db, ctx.orderRequests).execute(ctx.tenant.id, second!.id), BusinessRuleError);
      await assert.rejects(requests.execute(ctx.tenant.id, { status: 'maybe' }), ValidationError);
    });

    it('manages agents and channels, and cleans up on deletion', async () => {
      const ctx = await setup();
      const other = await new CreateAgent(db, ctx.agents).execute(ctx.tenant.id, { name: 'Bia', enabledTools: ['search_catalog'] });
      const updateChannel = new UpdateChannel(db, ctx.channels);
      assert.equal((await updateChannel.execute(ctx.tenant.id, ctx.created.channel.id, { agentId: other.id })).agentId, other.id);
      assert.equal((await updateChannel.execute(ctx.tenant.id, ctx.created.channel.id, { name: 'Novo nome' })).name, 'Novo nome');
      await assert.rejects(updateChannel.execute(ctx.tenant.id, ctx.created.channel.id, { agentId: randomUUID() }), NotFoundError);

      await new DeleteAgent(db, ctx.agents).execute(ctx.tenant.id, other.id);
      const channelRow = await db.run(ctx.tenant.id, async () => (await db.tx.select().from(schema.channels))[0]!);
      assert.equal(channelRow.agentId, null, 'channels keep working without an agent');
      await assert.rejects(new DeleteAgent(db, ctx.agents).execute(ctx.tenant.id, other.id), NotFoundError);

      ctx.llm.enqueue(say('oi'));
      await ctx.deliver(ctx.inbound(PHONE, 'olá'));
      // (the channel lost its agent above, so nothing was sent)
      assert.equal(ctx.whatsapp.sent.length, 0);

      await new DeleteChannel(db, ctx.channels, ctx.whatsapp).execute(ctx.tenant.id, ctx.created.channel.id);
      assert.deepEqual(ctx.whatsapp.deleted, [ctx.created.channel.instanceName]);
      assert.equal((await db.run(ctx.tenant.id, () => db.tx.select().from(schema.conversations))).length, 0, 'conversations go with the channel');
      assert.equal((await new ListConversations(db, ctx.conversations).execute(ctx.tenant.id)).items.length, 0);
      await assert.rejects(new DeleteChannel(db, ctx.channels, ctx.whatsapp).execute(ctx.tenant.id, ctx.created.channel.id), NotFoundError);
    });

    it('keeps conversations isolated between tenants', async () => {
      const [a, b] = await Promise.all([setup(), setup()]);
      a.llm.enqueue(say('resposta A'));
      await a.deliver(a.inbound(PHONE, 'oi A'));
      assert.equal((await db.run(b.tenant.id, () => db.tx.select().from(schema.conversations))).length, 0);
      assert.equal((await new ListConversations(db, b.conversations).execute(b.tenant.id)).items.length, 0);
      for (const table of ['agents', 'channels', 'conversations', 'messages', 'order_requests']) {
        const { rows } = await pool.query(`select count(*)::int as n from ${table}`);
        assert.equal(rows[0].n, 0, `${table} must be empty without any scope`);
      }
    });

    it('alerts the store team when the agent hands over or collects a custom request, escaping what the model says', async () => {
      const ctx = await setup();
      const admin = await createUser('admin@example.com');
      const operator = await createUser('operador@example.com');
      const invite = (user: typeof admin, role: 'admin' | 'operator') =>
        new InviteMember(db, memberships(), invitations()).execute(actorOf(ctx.tenant, ctx.tenant.owner), { email: user.email, role })
          .then((created) => new AcceptInvitation(db, memberships(), invitations()).execute(user, created.token));
      await invite(admin, 'admin');
      await invite(operator, 'operator');

      ctx.llm.enqueue(callTool('handoff_to_human', { reason: '<img src=x onerror=alert(1)> reembolso' }, 'h1'), say('Vou chamar alguém.'));
      await ctx.deliver(ctx.inbound(PHONE, 'Quero reembolso'));
      assert.ok(await eventually(() => ctx.mail.sent.length >= 2));

      const recipients = ctx.mail.sent.map((m) => m.to).sort();
      assert.deepEqual(recipients, [ctx.tenant.owner.email, 'admin@example.com'].sort(), 'owners and admins only, one message each');
      const [alert] = ctx.mail.sent;
      assert.equal(alert!.subject, 'Atendimento humano necessário');
      assert.ok(alert!.html.includes('Maria (+5545999990001)') && alert!.html.includes('&lt;img src=x'), 'the model\'s words are escaped');
      assert.ok(!alert!.html.includes('<img'));
      assert.ok(alert!.text.includes('https://app.example.com/conversations'));

      ctx.mail.sent.length = 0;
      ctx.llm.enqueue(callTool('request_custom_order', { items: [{ description: 'Capinha rosa', quantity: 2 }] }, 'r1'), say('Registrado.'));
      await ctx.deliver(ctx.inbound('5545999990009', 'Tem capinha rosa?'));
      assert.ok(await eventually(() => ctx.mail.sent.length >= 2));
      assert.ok(ctx.mail.sent.every((m) => m.subject === 'Nova solicitação de pedido fora do catálogo' && m.text.includes('2 x Capinha rosa')));
    });

    it('keeps working when e-mail is broken', async () => {
      const ctx = await setup();
      ctx.mail.throws = true;
      ctx.llm.enqueue(callTool('handoff_to_human', { reason: 'x' }, 'h1'), say('Vou chamar alguém.'));
      await ctx.deliver(ctx.inbound(PHONE, 'oi'));
      assert.equal(ctx.whatsapp.sent.at(-1)!.text, 'Vou chamar alguém.');
      assert.equal((await ctx.conversationOf(PHONE))!.status, 'human');
      assert.deepEqual(ctx.errors, []);
      assert.ok(await eventually(() => ctx.logs.some((line) => line.includes('staff alert failed'))));
    });
  });

  describe('e-mail notifications', () => {
    const APP_URL = 'https://app.example.com';

    async function team() {
      const mail = new FakeMail();
      const logs: string[] = [];
      const log = (message: string) => logs.push(message);
      const tenant = await createTenant('Importadora Foz');
      const notifier = new EmailTeamNotifier(db, new DrizzleTenantRepository(db), memberships(), mail, APP_URL, log);
      const invite = new InviteMember(db, memberships(), invitations(), undefined, notifier);
      return { mail, logs, log, tenant, notifier, invite, owner: actorOf(tenant, tenant.owner) };
    }

    it('e-mails the invitee a link with the token, naming the tenant and the inviter', async () => {
      const ctx = await team();
      const created = await ctx.invite.execute(ctx.owner, { email: 'Novo.Membro@Example.com', role: 'operator' });
      assert.ok(await eventually(() => ctx.mail.sent.length === 1));

      const email = ctx.mail.sent[0]!;
      assert.equal(email.to, 'novo.membro@example.com');
      assert.equal(email.subject, 'Convite para Importadora Foz');
      assert.ok(email.text.includes(`${APP_URL}/invite?token=${encodeURIComponent(created.token)}`));
      assert.ok(email.text.includes('operador') && email.text.includes('Test User'));
      assert.ok(!JSON.stringify(created).includes('webhook'), 'sanity');
    });

    it('does not e-mail an invalid or conflicting invitation, and re-inviting sends the new link', async () => {
      const ctx = await team();
      await assert.rejects(ctx.invite.execute(ctx.owner, { email: 'nope', role: 'operator' }), ValidationError);
      await assert.rejects(ctx.invite.execute(ctx.owner, { email: 'x@example.com', role: 'owner' }), ValidationError);
      await assert.rejects(ctx.invite.execute(ctx.owner, { email: ctx.tenant.owner.email, role: 'admin' }), ConflictError);
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(ctx.mail.sent.length, 0);

      const first = await ctx.invite.execute(ctx.owner, { email: 'p@example.com', role: 'support' });
      const second = await ctx.invite.execute(ctx.owner, { email: 'p@example.com', role: 'support' });
      assert.ok(await eventually(() => ctx.mail.sent.length === 2));
      assert.ok(ctx.mail.sent[1]!.text.includes(encodeURIComponent(second.token)));
      assert.notEqual(first.token, second.token);
    });

    it('never fails an invitation because of e-mail: provider failure, exceptions, or no APP_URL', async () => {
      const ctx = await team();
      ctx.mail.result = { success: false, provider: 'none', error: 'all providers failed (brevo, resend)' };
      const created = await ctx.invite.execute(ctx.owner, { email: 'a@example.com', role: 'support' });
      assert.ok(created.token);
      assert.ok(await eventually(() => ctx.logs.some((line) => line.includes('all providers failed'))));

      ctx.mail.throws = true;
      await ctx.invite.execute(ctx.owner, { email: 'b@example.com', role: 'support' });
      assert.ok(await eventually(() => ctx.logs.some((line) => line.includes('invitation e-mail failed'))));

      const silent = new EmailTeamNotifier(db, new DrizzleTenantRepository(db), memberships(), ctx.mail, null, ctx.log);
      ctx.mail.throws = false;
      ctx.mail.sent.length = 0;
      await new InviteMember(db, memberships(), invitations(), undefined, silent).execute(ctx.owner, { email: 'c@example.com', role: 'support' });
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(ctx.mail.sent.length, 0, 'no dashboard URL, no link to send');
    });

    it('alerts owners and admins individually, never operators, support or removed users', async () => {
      const ctx = await team();
      const add = async (email: string, role: 'admin' | 'operator' | 'support') => {
        const user = await createUser(email);
        const invite = await ctx.invite.execute(ctx.owner, { email, role });
        await new AcceptInvitation(db, memberships(), invitations()).execute(user, invite.token);
        return user;
      };
      const admin = await add('admin2@example.com', 'admin');
      await add('operador2@example.com', 'operator');
      await add('suporte2@example.com', 'support');
      await eventually(() => ctx.mail.sent.length >= 3);
      ctx.mail.sent.length = 0;

      const alerts = new EmailStaffAlerts(db, memberships(), ctx.mail, APP_URL, ctx.log);
      await alerts.notify(ctx.tenant.id, { title: 'Algo aconteceu', lines: ['Detalhe <b>x</b>'], actionPath: '/orders', actionLabel: 'Ver pedidos' });
      assert.deepEqual(ctx.mail.sent.map((m) => m.to).sort(), [ctx.tenant.owner.email, 'admin2@example.com'].sort());
      assert.ok(ctx.mail.sent.every((m) => typeof m.to === 'string'), 'one recipient per message');
      assert.ok(ctx.mail.sent[0]!.html.includes('Detalhe &lt;b&gt;x&lt;/b&gt;'));

      await new DeleteClerkUser(db, users(), memberships()).execute(admin.clerkUserId);
      ctx.mail.sent.length = 0;
      await alerts.notify(ctx.tenant.id, { title: 'De novo', lines: ['x'] });
      assert.deepEqual(ctx.mail.sent.map((m) => m.to), [ctx.tenant.owner.email], 'a deleted user no longer receives alerts');

      const other = await createTenant('Outro Tenant');
      ctx.mail.sent.length = 0;
      await alerts.notify(other.id, { title: 'Outro', lines: ['x'] });
      assert.deepEqual(ctx.mail.sent.map((m) => m.to), [other.owner.email], 'alerts never cross tenants');
    });

    async function shop(mail: FakeMail) {
      const tenant = await createTenant('Loja Co');
      const store = await createStore(tenant.id);
      const catalog = new DrizzleStoreCatalogRepository(db);
      const product = await new CreateProduct(db, new DrizzleProductRepository(db)).execute(tenant.id, { sku: `S-${randomUUID().slice(0, 6)}`, name: 'Cabo <USB>', retailPriceCents: 2_550 });
      await new PublishStoreProduct(db, catalog).execute(tenant.id, store.id, product.id, {});
      const credentials = new DrizzleGatewayCredentialRepository(db);
      await new SaveGatewayCredentials(db, credentials, vault).execute(tenant.id, store.id, 'pagarme', { secretKey: 'sk_test_mail0123456789' });
      const gateway = { createPaymentLink: async () => ({ providerLinkId: 'pl_1', url: 'https://checkout.test/mail-1' }), getOrder: async (): Promise<ProviderOrder> => { throw new Error('unused'); }, refundCharge: (): Promise<never> => Promise.reject(new Error('unused')) };
      const createLink = new CreatePaymentLink(db, orders(), credentials, new DrizzlePaymentRepository(db), gateway, vault);
      const logs: string[] = [];
      const alerts = new EmailStaffAlerts(db, memberships(), mail, APP_URL, (m) => logs.push(m));
      const notifier = new EmailCheckoutNotifier(mail, alerts, (m) => logs.push(m));
      const checkout = new StorefrontCheckout(db, new StoreLocator(db, new DrizzleStorefrontDirectory(db)), catalog, new DrizzleCustomerRepository(db), orders(), new DrizzleOrderAccessRepository(db), vault, createLink, undefined, notifier);
      return { tenant, store, product, checkout, logs };
    }

    it('confirms the order to the buyer and alerts the team, once per order', async () => {
      const mail = new FakeMail();
      const ctx = await shop(mail);
      const input = { items: [{ productId: ctx.product.id, quantity: 2 }], customer: { name: 'Maria <Silva>', email: 'Maria@Example.com', phone: '+55 45 99999-1111' }, idempotencyKey: `key-${randomUUID()}` };
      const result = await ctx.checkout.execute(ctx.store.slug, input);
      assert.ok(await eventually(() => mail.sent.length === 2));

      const confirmation = mail.sent.find((m) => m.to === 'maria@example.com')!;
      assert.equal(confirmation.subject, `Pedido ${result.reference} recebido - ${ctx.store.name}`);
      assert.equal(confirmation.fromName, ctx.store.name);
      assert.ok(confirmation.text.includes('https://checkout.test/mail-1') && confirmation.text.includes('2 x Cabo <USB>'));
      assert.ok(confirmation.html.includes('Cabo &lt;USB&gt;') && !confirmation.html.includes('<USB>'));
      assert.match(confirmation.text, /51,00/);

      const staff = mail.sent.find((m) => m.to !== 'maria@example.com')!;
      assert.equal(staff.to, ctx.tenant.owner.email);
      assert.ok(staff.subject.startsWith(`Novo pedido online ${result.reference}`));
      assert.ok(staff.html.includes('Maria &lt;Silva&gt;') && staff.text.includes(`${APP_URL}/orders`));

      mail.sent.length = 0;
      await ctx.checkout.execute(ctx.store.slug, input); // a retried request
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(mail.sent.length, 0, 'replays must not e-mail anyone again');
    });

    it('still alerts the team when the buyer gave only a phone, and survives broken e-mail', async () => {
      const mail = new FakeMail();
      const ctx = await shop(mail);
      await ctx.checkout.execute(ctx.store.slug, { items: [{ productId: ctx.product.id, quantity: 1 }], customer: { name: 'João', phone: '+55 45 98888-2222' } });
      assert.ok(await eventually(() => mail.sent.length === 1));
      assert.equal(mail.sent[0]!.to, ctx.tenant.owner.email);

      mail.throws = true;
      const result = await ctx.checkout.execute(ctx.store.slug, { items: [{ productId: ctx.product.id, quantity: 1 }], customer: { name: 'Ana', email: 'ana@example.com' } });
      assert.equal(result.status, 'pending_payment', 'the order is placed even if e-mail fails');
      assert.ok(await eventually(() => ctx.logs.some((line) => line.includes('failed'))));
    });

    it("sets the store's contact as Reply-To of the buyer's confirmation, only when it has one", async () => {
      const mail = new FakeMail();
      const ctx = await shop(mail);
      await ctx.checkout.execute(ctx.store.slug, { items: [{ productId: ctx.product.id, quantity: 1 }], customer: { name: 'Ana', email: 'ana@example.com' } });
      assert.ok(await eventually(() => mail.sent.some((m) => m.to === 'ana@example.com')));
      assert.equal(mail.sent.find((m) => m.to === 'ana@example.com')!.replyTo, undefined);

      await new UpdateStore(db, new DrizzleStoreRepository(db)).execute(ctx.tenant.id, ctx.store.id, { contactEmail: 'Atendimento@Loja.com' });
      mail.sent.length = 0;
      await ctx.checkout.execute(ctx.store.slug, { items: [{ productId: ctx.product.id, quantity: 1 }], customer: { name: 'Bia', email: 'bia@example.com' } });
      assert.ok(await eventually(() => mail.sent.some((m) => m.to === 'bia@example.com')));
      assert.equal(mail.sent.find((m) => m.to === 'bia@example.com')!.replyTo, 'atendimento@loja.com');
      assert.notEqual(mail.sent.find((m) => m.to !== 'bia@example.com')?.replyTo, 'atendimento@loja.com', 'staff alerts keep the platform reply-to');
    });
  });

  describe('dashboard API: catalog, customers, orders, store settings, summary', () => {
    const productsUc = {
      list: () => {
        const uc = new ListProducts(db, new DrizzleProductRepository(db));
        return { execute: async (...args: Parameters<ListProducts['execute']>) => (await uc.execute(...args)).items };
      },
      page: () => new ListProducts(db, new DrizzleProductRepository(db)),
      get: () => new GetProduct(db, new DrizzleProductRepository(db)),
      update: () => new UpdateProduct(db, new DrizzleProductRepository(db)),
    };
    const customersUc = {
      list: () => {
        const uc = new ListCustomers(db, new DrizzleCustomerRepository(db));
        return { execute: async (...args: Parameters<ListCustomers['execute']>) => (await uc.execute(...args)).items };
      },
      page: () => new ListCustomers(db, new DrizzleCustomerRepository(db)),
      get: () => new GetCustomer(db, new DrizzleCustomerRepository(db)),
      update: () => new UpdateCustomer(db, new DrizzleCustomerRepository(db)),
    };
    const storeSettings = (tenantId: string, storeId: string, input: Parameters<UpdateStore['execute']>[2]) =>
      new UpdateStore(db, new DrizzleStoreRepository(db)).execute(tenantId, storeId, input);

    it('edits, deactivates, searches and isolates products', async () => {
      const [a, b] = await Promise.all([createTenant('Cat A'), createTenant('Cat B')]);
      const first = await createProduct(a.id);
      const second = await new CreateProduct(db, new DrizzleProductRepository(db)).execute(a.id, { sku: 'CABO-USB', name: 'Cabo Turbo', retailPriceCents: 1_000 });

      const edited = await productsUc.update().execute(a.id, first.id, { name: 'Fone Bluetooth', retailPriceCents: 25_000, wholesalePriceCents: 20_000, imageUrls: ['https://img.example.com/fone.jpg'], description: 'Com estojo' });
      assert.deepEqual([edited.name, edited.retailPriceCents, edited.wholesalePriceCents, edited.description], ['Fone Bluetooth', 25_000, 20_000, 'Com estojo']);
      const cleared = await productsUc.update().execute(a.id, first.id, { wholesalePriceCents: null, description: null });
      assert.deepEqual([cleared.wholesalePriceCents, cleared.description, cleared.name], [null, null, 'Fone Bluetooth']);
      assert.equal((await productsUc.get().execute(a.id, first.id)).retailPriceCents, 25_000);

      await assert.rejects(productsUc.update().execute(a.id, first.id, { sku: 'CABO-USB' }), ConflictError);
      await assert.rejects(productsUc.update().execute(a.id, first.id, {}), ValidationError);
      await assert.rejects(productsUc.update().execute(a.id, first.id, { retailPriceCents: -1 }), ValidationError);
      await assert.rejects(productsUc.update().execute(a.id, first.id, { imageUrls: ['http://insecure.example.com/x.jpg'] }), ValidationError);
      await assert.rejects(productsUc.update().execute(b.id, first.id, { name: 'hacked' }), NotFoundError);
      await assert.rejects(productsUc.get().execute(b.id, first.id), NotFoundError);

      assert.deepEqual((await productsUc.list().execute(a.id, { q: 'cabo' })).map((p) => p.id), [second.id], 'matches name or sku, case-insensitively');
      assert.deepEqual((await productsUc.list().execute(a.id, { q: 'cabo-u' })).map((p) => p.id), [second.id]);
      assert.equal((await productsUc.list().execute(a.id, { q: '100%_' })).length, 0, 'wildcards are literal');
      await productsUc.update().execute(a.id, second.id, { active: false });
      assert.deepEqual((await productsUc.list().execute(a.id, { active: false })).map((p) => p.id), [second.id]);
      assert.deepEqual((await productsUc.list().execute(a.id, { active: true })).map((p) => p.id), [first.id]);
    });

    it('generates a SKU when none is given, unique per tenant', async () => {
      const tenant = await createTenant('Sku Auto');
      const create = new CreateProduct(db, new DrizzleProductRepository(db));
      const first = await create.execute(tenant.id, { name: 'Dior Sauvage Eau de Toilette', retailPriceCents: 10_000 });
      const second = await create.execute(tenant.id, { sku: '  ', name: 'Dior Sauvage Eau de Toilette', retailPriceCents: 10_000 });
      assert.match(first.sku, /^DIOR-SAUVAGE-EAU-[2-9A-HJKMNP-Z]{4}$/);
      assert.notEqual(first.sku, second.sku);
      assert.equal((await productsUc.get().execute(tenant.id, first.id)).sku, first.sku);
    });

    it('stores brand and tags, filters by them and lists the facets of the tenant only', async () => {
      const [a, b] = await Promise.all([createTenant('Brand A'), createTenant('Brand B')]);
      const create = (tenantId: string, input: { name: string; brand?: string; tags?: string[] }) =>
        new CreateProduct(db, new DrizzleProductRepository(db)).execute(tenantId, { sku: `B-${randomUUID().slice(0, 8)}`, retailPriceCents: 10_000, ...input });
      const sauvage = await create(a.id, { name: 'Sauvage EDT 100ml', brand: 'Dior', tags: ['Masculino', 'amadeirado'] });
      const missDior = await create(a.id, { name: 'Miss Dior EDP', brand: 'dior', tags: ['feminino'] });
      const khamrah = await create(a.id, { name: 'Khamrah', brand: 'Lattafa', tags: ['masculino'] });
      await create(b.id, { name: 'Outro', brand: 'Dior', tags: ['masculino'] });

      assert.deepEqual([sauvage.brand, sauvage.tags], ['Dior', ['masculino', 'amadeirado']]);
      const reread = await productsUc.get().execute(a.id, sauvage.id);
      assert.deepEqual([reread.brand, reread.tags], ['Dior', ['masculino', 'amadeirado']], 'persisted as normalized');

      const ids = async (query: Parameters<ListProducts['execute']>[1]) => (await productsUc.list().execute(a.id, query)).map((p) => p.id).sort();
      assert.deepEqual(await ids({ brand: 'DIOR' }), [missDior.id, sauvage.id].sort(), 'brand matches case-insensitively, whole name');
      assert.deepEqual(await ids({ brand: 'Di' }), []);
      assert.deepEqual(await ids({ tag: 'MASCULINO' }), [khamrah.id, sauvage.id].sort());
      assert.deepEqual(await ids({ tag: ['masculino', 'amadeirado'] }), [sauvage.id], 'every tag must match');
      assert.deepEqual(await ids({ brand: 'dior', tag: 'masculino' }), [sauvage.id]);
      assert.deepEqual(await ids({ q: 'latt' }), [khamrah.id], 'the text search also matches the brand');
      assert.equal((await productsUc.page().execute(a.id, { brand: 'Dior' })).total, 2);

      const facets = await new GetCatalogFacets(db, new DrizzleProductRepository(db)).execute(a.id);
      assert.deepEqual(facets.brands.map((brand) => [brand.name.toLowerCase(), brand.productCount]), [['dior', 2], ['lattafa', 1]], 'grouped case-insensitively, most used first, this tenant only');
      assert.deepEqual(facets.tags, [{ name: 'masculino', productCount: 2 }, { name: 'amadeirado', productCount: 1 }, { name: 'feminino', productCount: 1 }]);

      const cleared = await productsUc.update().execute(a.id, khamrah.id, { brand: null, tags: null });
      assert.deepEqual([cleared.brand, cleared.tags], [null, []]);

      // Accents are ignored too: one brand, shown with its most used spelling (the accented one on a tie)
      const idole = await create(a.id, { name: 'Idôle', brand: 'Lancôme' });
      const lavie = await create(a.id, { name: 'La Vie Est Belle', brand: 'LANCOME' });
      assert.deepEqual(await ids({ brand: 'lancome' }), [idole.id, lavie.id].sort());
      assert.deepEqual(await ids({ brand: 'Lancôme' }), [idole.id, lavie.id].sort());
      assert.deepEqual(await ids({ q: 'idole' }), [idole.id], 'the text search ignores accents');
      const accented = await new GetCatalogFacets(db, new DrizzleProductRepository(db)).execute(a.id);
      assert.deepEqual(accented.brands.filter((brand) => brand.name.toLowerCase().startsWith('lanc')), [{ name: 'Lancôme', productCount: 2 }]);
      await assert.rejects(productsUc.update().execute(a.id, sauvage.id, { tags: Array.from({ length: 21 }, (_, i) => `t${i}`) }), ValidationError);
    });

    it('does not change past orders when a product is edited', async () => {
      const tenant = await createTenant('Hist');
      const store = await createStore(tenant.id);
      const customer = await createCustomer(tenant.id);
      const product = await createProduct(tenant.id);
      const order = await createOrder.run(tenant.id, { storeId: store.id, customerId: customer.id, items: [{ productId: product.id, quantity: 2 }] });
      await productsUc.update().execute(tenant.id, product.id, { name: 'Novo nome', retailPriceCents: 99_999 });
      const stored = await new GetOrder(db, orders()).execute(tenant.id, order.id);
      assert.equal(stored.totalCents, 20_000);
      assert.equal(stored.items[0]!.description, 'Produto');
    });

    it('edits and searches customers', async () => {
      const [a, b] = await Promise.all([createTenant('Cli A'), createTenant('Cli B')]);
      const maria = await new CreateCustomer(db, new DrizzleCustomerRepository(db)).execute(a.id, { name: 'Maria Silva', phone: '+55 45 99999-1234', email: 'Maria@Example.com' });
      await new CreateCustomer(db, new DrizzleCustomerRepository(db)).execute(a.id, { name: 'João Souza', phone: '(11) 98888-0000' });

      const updated = await customersUc.update().execute(a.id, maria.id, { kind: 'wholesale', email: 'NOVO@Example.com', phone: null });
      assert.deepEqual([updated.kind, updated.email, updated.phone, updated.name], ['wholesale', 'novo@example.com', null, 'Maria Silva']);
      await assert.rejects(customersUc.update().execute(a.id, maria.id, { email: 'nope' }), ValidationError);
      await assert.rejects(customersUc.update().execute(a.id, maria.id, {}), ValidationError);
      await assert.rejects(customersUc.update().execute(b.id, maria.id, { name: 'x' }), NotFoundError);
      await assert.rejects(customersUc.get().execute(b.id, maria.id), NotFoundError);

      assert.deepEqual((await customersUc.list().execute(a.id, { q: 'silva' })).map((c) => c.name), ['Maria Silva']);
      assert.deepEqual((await customersUc.list().execute(a.id, { q: 'novo@' })).map((c) => c.name), ['Maria Silva']);
      assert.deepEqual((await customersUc.list().execute(a.id, { q: '98888' })).map((c) => c.name), ['João Souza'], 'phone digits, ignoring formatting');
      assert.equal((await customersUc.list().execute(a.id, { q: 'zzz' })).length, 0);
    });

    it('lists orders with customer and store names, filters and search', async () => {
      const tenant = await createTenant('Pedidos');
      const [store1, store2] = [await createStore(tenant.id), await createStore(tenant.id)];
      const ana = await new CreateCustomer(db, new DrizzleCustomerRepository(db)).execute(tenant.id, { name: 'Ana Lima' });
      const bia = await new CreateCustomer(db, new DrizzleCustomerRepository(db)).execute(tenant.id, { name: 'Bia Costa' });
      const item = [{ description: 'Lote', quantity: 1, unitPriceCents: 1_000 }];
      const o1 = await createOrder.run(tenant.id, { storeId: store1.id, customerId: ana.id, items: item });
      const o2 = await createOrder.run(tenant.id, { storeId: store2.id, customerId: bia.id, items: item });
      await new MarkOrderPaid(db, orders()).execute(tenant.id, o2.id);

      const list = (filter: Parameters<ListOrders['execute']>[1] = {}) => new ListOrders(db, orders()).execute(tenant.id, filter).then((page) => page.items);
      const all = await list();
      assert.deepEqual(all.map((o) => o.id), [o2.id, o1.id], 'newest first');
      const row = all.find((o) => o.id === o2.id)!;
      assert.deepEqual([row.customerName, row.storeName, row.status, row.paidAt instanceof Date], ['Bia Costa', 'Loja', 'paid', true]);
      assert.equal(all.find((o) => o.id === o1.id)!.paidAt, null);

      assert.deepEqual((await list({ storeId: store1.id })).map((o) => o.id), [o1.id]);
      assert.deepEqual((await list({ customerId: bia.id })).map((o) => o.id), [o2.id]);
      assert.deepEqual((await list({ q: 'lima' })).map((o) => o.id), [o1.id]);
      assert.deepEqual((await list({ q: o2.id.slice(0, 8).toUpperCase() })).map((o) => o.id), [o2.id], 'by order reference');
      assert.deepEqual((await list({ status: 'paid' })).map((o) => o.id), [o2.id]);
      await assert.rejects(list({ storeId: 'nope' }), ValidationError);

      const other = await createTenant('Outro');
      assert.equal((await new ListOrders(db, orders()).execute(other.id)).items.length, 0);
    });

    it('stores settings, serves the public profile without private data, and honors suspension and slug history', async () => {
      const tenant = await createTenant('Perfil');
      const store = await createStore(tenant.id, `perfil-${randomUUID().slice(0, 6)}`);
      const updated = await storeSettings(tenant.id, store.id, {
        description: 'Importados do Paraguai',
        logoUrl: 'https://cdn.example.com/logo.png',
        primaryColor: '#AA00BB',
        contactEmail: 'Contato@Loja.com',
        contactPhone: '+55 45 99999-0000',
        externalFrontendUrl: 'https://vitrine.example.com',
        allowedOrigins: ['https://extra.example.com'],
      });
      assert.deepEqual([updated.primaryColor, updated.contactEmail, updated.externalFrontendUrl, updated.allowedOrigins], ['#aa00bb', 'contato@loja.com', 'https://vitrine.example.com', ['https://extra.example.com']]);
      await assert.rejects(storeSettings(tenant.id, store.id, { logoUrl: 'http://x.com/a.png' }), ValidationError);
      await assert.rejects(storeSettings(tenant.id, store.id, {}), ValidationError);
      await assert.rejects(storeSettings(tenant.id, store.id, { status: 'banished' }), ValidationError);

      const profileOf = (slug: string) => new GetPublicStore(db, new DrizzleStorefrontDirectory(db)).execute(slug);
      const profile = await profileOf(store.slug);
      assert.deepEqual(profile, {
        slug: store.slug,
        name: 'Loja',
        description: 'Importados do Paraguai',
        logoUrl: 'https://cdn.example.com/logo.png',
        primaryColor: '#aa00bb',
        contactEmail: 'contato@loja.com',
        contactPhone: '+55 45 99999-0000',
        customDomain: null,
        redirectToSlug: null,
        externalFrontendUrl: 'https://vitrine.example.com',
        theme: null,
        banners: [],
        testMode: false,
        onlinePayments: false,
      });
      assert.ok(!JSON.stringify(profile).includes(tenant.id) && !('allowedOrigins' in profile), 'the extra origins stay private: only the main address is public, as the external frontend');

      const renamed = `novo-${randomUUID().slice(0, 6)}`;
      await storeSettings(tenant.id, store.id, { slug: renamed });
      assert.equal((await profileOf(store.slug)).redirectToSlug, renamed, 'the old slug points to the new one');

      await storeSettings(tenant.id, store.id, { status: 'suspended' });
      await assert.rejects(profileOf(renamed), NotFoundError);
      await storeSettings(tenant.id, store.id, { status: 'active', externalFrontendUrl: null, description: null });
      assert.equal((await profileOf(renamed)).description, null);
    });

    it('lets browsers from a store allowed origin call the public API, for that store only', async () => {
      const [a, b] = await Promise.all([createTenant('Cors A'), createTenant('Cors B')]);
      const storeA = await createStore(a.id);
      const storeB = await createStore(b.id);
      await storeSettings(a.id, storeA.id, { externalFrontendUrl: 'https://vitrine-a.example.com', allowedOrigins: ['https://extra-a.example.com'] });
      const cors = new ResolvePublicCors(db, new DrizzleStorefrontDirectory(db), 'plat.example.com', 0);

      assert.equal(await cors.allowedOrigin('https://vitrine-a.example.com', storeA.slug), 'https://vitrine-a.example.com');
      assert.equal(await cors.allowedOrigin('https://extra-a.example.com', storeA.slug), 'https://extra-a.example.com', 'an "also allowed" origin');
      assert.equal(await cors.allowedOrigin('https://extra-a.example.com'), 'https://extra-a.example.com');
      assert.equal(await cors.allowedOrigin('https://vitrine-a.example.com', storeB.slug), null);
      assert.equal(await cors.allowedOrigin('https://vitrine-a.example.com'), 'https://vitrine-a.example.com', 'order pages find the store through the origin');
      assert.equal(await cors.allowedOrigin('https://nao-listada.example.com'), null);
      assert.equal(await cors.allowedOrigin('https://plat.example.com', storeB.slug), 'https://plat.example.com', 'the platform domain serves every store by path');
      assert.equal(await cors.allowedOrigin(`https://${storeB.slug}.plat.example.com`, storeB.slug), null, 'platform subdomains are not store addresses');
      assert.equal(await cors.allowedOrigin(`https://${storeB.slug}.plat.example.com`), null);

      await storeSettings(a.id, storeA.id, { externalFrontendUrl: null });
      assert.equal(await cors.allowedOrigin('https://vitrine-a.example.com', storeA.slug), null, 'removing the main address revokes access');
      assert.equal(await cors.allowedOrigin('https://extra-a.example.com', storeA.slug), null, 'and the extra origins with it');
    });

    it('stores the delivery address on orders: at creation, by staff, and in the public view', async () => {
      const tenant = await createTenant('Endereço');
      const store = await createStore(tenant.id);
      const customer = await createCustomer(tenant.id);
      const address = { recipientName: 'Maria Silva', postalCode: '01310-100', street: 'Av. Paulista', number: '1000', complement: null, neighborhood: 'Bela Vista', city: 'São Paulo', state: 'sp' };
      const item = [{ description: 'Lote', quantity: 1, unitPriceCents: 1_000 }];

      const bare = await createOrder.run(tenant.id, { storeId: store.id, customerId: customer.id, items: item });
      assert.equal(bare.shippingAddress, null);
      const withAddress = await new CreateOrder(db, orders(), new DrizzleOrderingCatalog(db)).execute(tenant.id, { storeId: store.id, customerId: customer.id, items: item, shippingAddress: address });
      assert.equal(withAddress.shippingAddress?.postalCode, '01310100');
      assert.equal(withAddress.shippingAddress?.state, 'SP');
      await assert.rejects(new CreateOrder(db, orders(), new DrizzleOrderingCatalog(db)).execute(tenant.id, { storeId: store.id, customerId: customer.id, items: item, shippingAddress: { ...address, postalCode: '12' } }), ValidationError);

      const update = new UpdateOrder(db, orders());
      const fixed = await update.execute(tenant.id, bare.id, { shippingAddress: address, notes: 'Entregar à tarde' });
      assert.deepEqual([fixed.shippingAddress?.city, fixed.notes], ['São Paulo', 'Entregar à tarde']);
      assert.equal((await update.execute(tenant.id, bare.id, { shippingAddress: null })).shippingAddress, null);
      assert.equal((await update.execute(tenant.id, bare.id, { notes: 'x' })).notes, 'x', 'a missing field is kept');
      await assert.rejects(update.execute(tenant.id, bare.id, {}), ValidationError);
      await new CancelOrder(db, orders()).execute(tenant.id, bare.id);
      await assert.rejects(update.execute(tenant.id, bare.id, { notes: 'late' }), BusinessRuleError);

      const detail = await new GetOrder(db, orders()).execute(tenant.id, withAddress.id);
      assert.equal(detail.customer?.name, 'Cliente');
      assert.equal(detail.store?.name, 'Loja');
      assert.equal(detail.shippingAddress?.recipientName, 'Maria Silva');
    });

    it('keeps order items in the order they were entered', async () => {
      const tenant = await createTenant('Ordem');
      const store = await createStore(tenant.id);
      const customer = await createCustomer(tenant.id);
      const descriptions = Array.from({ length: 12 }, (_, i) => `Item ${String(i).padStart(2, '0')}`);
      const order = await createOrder.run(tenant.id, { storeId: store.id, customerId: customer.id, items: descriptions.map((description) => ({ description, quantity: 1, unitPriceCents: 100 })) });
      const stored = await new GetOrder(db, orders()).execute(tenant.id, order.id);
      assert.deepEqual(stored.items.map((item) => item.description), descriptions);

      await new MarkOrderPaid(db, orders()).execute(tenant.id, order.id);
      const reversed = [...stored.items].reverse().slice(0, 4);
      await new AddShipment(db, orders()).execute(tenant.id, order.id, { items: reversed.map((item) => ({ orderItemId: item.id, quantity: 1 })) });
      const withShipment = await new GetOrder(db, orders()).execute(tenant.id, order.id);
      assert.deepEqual(
        withShipment.shipments[0]!.items.map((entry) => withShipment.items.find((item) => item.id === entry.orderItemId)!.description),
        descriptions.slice(8),
        'shipment items follow the order item sequence',
      );
    });

    it('saves a store theme, exposes it on the public profile, and ignores a stored theme that became invalid', async () => {
      const [a, b] = await Promise.all([createTenant('Tema A'), createTenant('Tema B')]);
      const store = await createStore(a.id);
      const themes = () => new DrizzleThemeRepository(db);
      const theme = {
        version: 1, palette: { primary: '#0a7d3b', accent: '#f59e0b', background: '#ffffff', surface: '#f8fafc', text: '#111827', muted: '#4b5563' },
        fontPair: 'elegant', radius: 'lg', density: 'spacious',
        layout: { header: 'centered', hero: 'split', grid: 'grid-4', card: 'shadow', footer: 'columns' },
        hero: { headline: 'Direto do Paraguai', subheadline: 'Envio para todo o Brasil', ctaLabel: 'Comprar' },
        sections: ['featured', 'benefits', 'contact'], about: null, benefits: [{ title: 'Envio rápido', text: 'Postamos em até 2 dias.' }],
      };

      assert.deepEqual(await new GetStoreTheme(db, themes()).execute(a.id, store.id), { theme: null });
      const saved = await new SaveStoreTheme(db, themes()).execute(a.id, store.id, theme);
      assert.equal(saved.theme?.fontPair, 'elegant');
      assert.equal((await new GetStoreTheme(db, themes()).execute(a.id, store.id)).theme?.layout.hero, 'split');
      await assert.rejects(new SaveStoreTheme(db, themes()).execute(b.id, store.id, theme), NotFoundError);
      await assert.rejects(new GetStoreTheme(db, themes()).execute(b.id, store.id), NotFoundError);

      const profileOf = () => new GetPublicStore(db, new DrizzleStorefrontDirectory(db)).execute(store.slug);
      assert.equal((await profileOf()).theme?.hero.headline, 'Direto do Paraguai');

      await db.run(a.id, () => db.tx.update(schema.stores).set({ theme: { version: 99, junk: true } }).where(eq(schema.stores.id, store.id)));
      assert.equal((await profileOf()).theme, null, 'an outdated theme falls back to the default look');

      await new SaveStoreTheme(db, themes()).execute(a.id, store.id, theme);
      assert.equal((await new SaveStoreTheme(db, themes()).execute(a.id, store.id, null)).theme, null);
      assert.equal((await profileOf()).theme, null);

      // preview round trip through the real directory
      const secret = Buffer.alloc(32, 3);
      const preview = await new CreateThemePreview(db, themes(), secret).execute(a.id, store.id, theme);
      assert.equal((await new GetThemePreview(db, new DrizzleStorefrontDirectory(db), secret).execute(store.slug, preview.token)).theme.hero.ctaLabel, 'Comprar');
    });

    it('saves home banners, publishes only the visible ones on the public profile, and isolates tenants', async () => {
      const [a, b] = await Promise.all([createTenant('Banner A'), createTenant('Banner B')]);
      const store = await createStore(a.id);
      const update = (tenantId: string, banners: unknown[]) => new UpdateStore(db, new DrizzleStoreRepository(db)).execute(tenantId, store.id, { banners });
      const profile = (now: Date) => new GetPublicStore(db, new DrizzleStorefrontDirectory(db), () => now).execute(store.slug);
      const picture = (name: string) => `https://cdn.example.com/${name}.jpg`;

      assert.deepEqual((await profile(new Date())).banners, [], 'a store starts with no banners');
      const saved = await update(a.id, [
        { imageUrl: picture('always'), alt: 'Sempre', title: 'Sempre', ctaLabel: 'Ver', link: '/perfumes' },
        { imageUrl: picture('natal'), mobileImageUrl: picture('natal-m'), alt: 'Natal', link: 'https://wa.me/5545999990000', startsAt: '2026-12-20T00:00:00Z', endsAt: '2026-12-26T00:00:00Z' },
        { imageUrl: picture('off'), alt: 'Desligado', active: false },
      ]);
      assert.equal(saved.banners.length, 3);

      const before = await profile(new Date('2026-12-19T23:59:59Z'));
      assert.deepEqual(before.banners.map((banner) => banner.alt), ['Sempre']);
      const during = await profile(new Date('2026-12-20T00:00:00Z'));
      assert.deepEqual(during.banners.map((banner) => banner.alt), ['Sempre', 'Natal'], 'the owner\'s order is kept');
      assert.equal(during.banners[1]!.mobileImageUrl, picture('natal-m'));
      assert.equal('active' in during.banners[0]!, false, 'the switch and the schedule stay private');
      assert.deepEqual((await profile(new Date('2026-12-26T00:00:00Z'))).banners.map((banner) => banner.alt), ['Sempre'], 'the end is exclusive');

      const read = await new GetStore(db, new DrizzleStoreRepository(db)).execute(a.id, store.id);
      assert.equal(read.banners.length, 3, 'the owner still sees every banner, with its schedule');
      assert.equal(read.banners[1]!.startsAt, '2026-12-20T00:00:00.000Z');
      await assert.rejects(update(b.id, []), NotFoundError);

      assert.deepEqual((await update(a.id, [])).banners, []);
    });

    it('gets a single store', async () => {
      const [a, b] = await Promise.all([createTenant('Loja A'), createTenant('Loja B')]);
      const store = await createStore(a.id);
      const get = (tenantId: string) => new GetStore(db, new DrizzleStoreRepository(db)).execute(tenantId, store.id);
      assert.equal((await get(a.id)).slug, store.slug);
      await assert.rejects(get(b.id), NotFoundError);
    });

    it('summarizes the tenant dashboard from its own data only', async () => {
      const [a, b] = await Promise.all([createTenant('Resumo A'), createTenant('Resumo B')]);
      const store = await createStore(a.id);
      const customer = await createCustomer(a.id);
      const make = async (total: number, paid: boolean, paidAt?: Date) => {
        const order = await createOrder.run(a.id, { storeId: store.id, customerId: customer.id, items: [{ description: 'x', quantity: 1, unitPriceCents: total }] });
        if (paid) {
          await new MarkOrderPaid(db, orders()).execute(a.id, order.id);
          if (paidAt) await db.run(a.id, () => db.tx.update(schema.orders).set({ paidAt }).where(eq(schema.orders.id, order.id)));
        }
        return order;
      };
      const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000);
      await make(10_000, true); // today
      await make(5_000, true, daysAgo(40)); // two months ago at most: previous month or older
      await make(7_000, false);
      const cancelled = await make(3_000, true);
      await new CancelOrder(db, orders()).execute(a.id, cancelled.id).catch(() => undefined);
      await db.run(a.id, () => db.tx.update(schema.orders).set({ status: 'cancelled' }).where(eq(schema.orders.id, cancelled.id)));

      const summary = await db.run(a.id, () => new DrizzleSummaryReader(db).read());
      assert.equal(summary.orders.byStatus.pending_payment, 1);
      assert.equal(summary.orders.byStatus.cancelled, 1);
      assert.equal(summary.orders.byStatus.paid, 2);
      assert.equal(summary.orders.awaitingShipment, 2);
      assert.equal(summary.revenue.todayCents, 10_000, 'cancelled orders do not count');
      assert.equal(summary.revenue.monthCents >= 10_000, true);
      assert.deepEqual([summary.pendingOrderRequests, summary.conversationsWithStaff], [0, 0]);

      const empty = await db.run(b.id, () => new DrizzleSummaryReader(db).read());
      assert.deepEqual(empty.orders.byStatus, { pending_payment: 0, paid: 0, in_fulfillment: 0, completed: 0, cancelled: 0 });
      assert.deepEqual(empty.revenue, { todayCents: 0, monthCents: 0, previousMonthCents: 0 });
    });
  });

  describe('billing (Stripe subscriptions and the revenue fee)', () => {
    const at = (iso: string) => new Date(iso);
    const PLANS = testCatalog([
      planFixture('free', { isDefault: true, name: 'Free', feeBps: 300, limits: { stores: 1, members: 2, agents: 1, aiRepliesPerMonth: 2 } }),
      planFixture('pro', { name: 'Pro', feeBps: 100, limits: { stores: 5, members: 10 }, prices: [priceFixture('price_pro', 19_900)] }),
    ]).catalog;
    const subscriptions = () => new DrizzleSubscriptionRepository(db);
    const fees = () => new DrizzleFeePeriodRepository(db);

    class FakeStripe {
      subs = new Map<string, StripeSubscriptionView>();
      items: Parameters<BillingGateway['addInvoiceItem']>[0][] = [];
      settlements: Parameters<BillingGateway['createSettlementInvoice']>[0][] = [];
      customers = 0;
      checkouts: Parameters<BillingGateway['createCheckoutSession']>[0][] = [];
      failing = false;
      gateway: BillingGateway = {
        createCustomer: async () => ({ id: `cus_${randomUUID().slice(0, 8)}_${++this.customers}` }),
        createCheckoutSession: async (input) => {
          this.checkouts.push(input);
          return { url: 'https://checkout.stripe.test/s' };
        },
        createPortalSession: async () => ({ url: 'https://billing.stripe.test/p' }),
        getSubscription: async (id) => this.subs.get(id)!,
        cancelSubscription: async (id) => {
          const view = this.subs.get(id);
          if (view) this.subs.set(id, { ...view, status: 'canceled', endedAt: new Date() });
        },
        endTrial: async (id) => {
          const view = this.subs.get(id);
          if (view) this.subs.set(id, { ...view, status: 'active' });
        },
        addInvoiceItem: async (input) => {
          if (this.failing) throw new Error('stripe is down');
          this.items.push(input);
          return { id: `ii_${this.items.length}` };
        },
        createSettlementInvoice: async (input) => {
          if (this.failing) throw new Error('stripe is down');
          this.settlements.push(input);
          return { invoiceId: `in_final_${this.settlements.length}` };
        },
        createProduct: async () => ({ id: 'prod_unused' }),
        createPrice: async () => ({ id: 'price_unused' }),
        getPrice: async () => null,
        deactivatePrice: async () => undefined,
        allowPriceInPortal: async () => 'manual',
      };
    }

    const verifier = {
      verify: (rawBody: Buffer, signature: string | undefined): BillingEvent => {
        if (signature !== 'valid') throw new UnauthenticatedError('Invalid Stripe signature');
        return JSON.parse(rawBody.toString('utf8')) as BillingEvent;
      },
    };
    const webhook = (stripe: FakeStripe, now = at('2026-06-15T12:30:00Z')) =>
      new HandleStripeWebhook(verifier, stripe.gateway, db, subscriptions(), fees(), new DrizzleRevenueRepository(db), new DrizzleWebhookEventRepository(db), PLANS, undefined, {
        newId: randomUUID,
        now: () => now,
      });
    const send = (handler: HandleStripeWebhook, event: BillingEvent) => handler.execute(Buffer.from(JSON.stringify(event)), 'valid');
    // Stripe invoice ids are unique across tenants (and so is the ledger key), so reruns on the same database need new ones
    const RUN = `_${randomUUID().slice(0, 8)}`;
    const inv = (invoiceId: string) => `${invoiceId}${RUN}`;
    const renewalInvoice = (customerId: string, invoiceId: string, periodEnd: string, subscriptionId: string): BillingEvent => ({
      id: `evt_${randomUUID()}`,
      type: 'invoice.created',
      object: {
        id: inv(invoiceId),
        customer: customerId,
        billing_reason: 'subscription_cycle',
        currency: 'brl',
        period_end: Math.floor(at(periodEnd).getTime() / 1000),
        parent: { subscription_details: { subscription: subscriptionId } },
      },
    });

    /** A tenant that subscribed to Pro on May 15, with its Stripe counterpart. */
    async function subscribedTenant(stripe: FakeStripe, name = 'Billing') {
      const tenant = await createTenant(name);
      const customerId = `cus_${randomUUID().slice(0, 12)}`;
      const subscriptionId = `sub_${randomUUID().slice(0, 12)}`;
      const view: StripeSubscriptionView = {
        id: subscriptionId,
        customerId,
        status: 'active',
        priceId: 'price_pro',
        currency: 'brl',
        startedAt: at('2026-05-15T12:00:00Z'),
        currentPeriodStart: at('2026-05-15T12:00:00Z'),
        currentPeriodEnd: at('2026-06-15T12:00:00Z'),
        cancelAtPeriodEnd: false,
        endedAt: null,
      };
      stripe.subs.set(subscriptionId, view);
      await db.run(tenant.id, () =>
        subscriptions().insertIfAbsent({
          id: randomUUID(),
          tenantId: tenant.id,
          stripeCustomerId: customerId,
          stripeSubscriptionId: subscriptionId,
          planKey: 'pro',
          stripePriceId: 'price_pro',
          status: 'active',
          currency: 'brl',
          startedAt: view.startedAt,
          currentPeriodStart: view.currentPeriodStart,
          currentPeriodEnd: view.currentPeriodEnd,
          cancelAtPeriodEnd: false,
          finalSettledAt: null,
          createdAt: view.startedAt,
          updatedAt: view.startedAt,
        }),
      );
      return { tenant, customerId, subscriptionId, view };
    }

    async function shopOf(tenantId: string) {
      return { store: await createStore(tenantId), customer: await createCustomer(tenantId) };
    }

    async function orderPaidAt(
      tenantId: string,
      shop: { store: { id: string }; customer: { id: string } },
      totalCents: number,
      paidAt: string,
      state: 'paid' | 'cancelled' | 'refunded' = 'paid',
    ) {
      const order = await createOrder.run(tenantId, {
        storeId: shop.store.id,
        customerId: shop.customer.id,
        items: [{ description: 'Lote', quantity: 1, unitPriceCents: totalCents }],
      });
      await new MarkOrderPaid(db, orders()).execute(tenantId, order.id);
      await db.run(tenantId, async () => {
        await db.tx
          .update(schema.orders)
          .set({ paidAt: at(paidAt), ...(state === 'cancelled' ? { status: 'cancelled' } : {}) })
          .where(eq(schema.orders.id, order.id));
        if (state === 'refunded') {
          await db.tx.insert(schema.payments).values({
            tenantId,
            orderId: order.id,
            storeId: shop.store.id,
            provider: 'pagarme',
            status: 'refunded',
            amountCents: totalCents,
          });
        }
      });
      return order;
    }

    it('adds the fee to the renewal invoice from the paid orders of the period only', async () => {
      const stripe = new FakeStripe();
      const a = await subscribedTenant(stripe, 'Tenant A');
      const shopA = await shopOf(a.tenant.id);
      await orderPaidAt(a.tenant.id, shopA, 100_000, '2026-05-20T10:00:00Z');
      await orderPaidAt(a.tenant.id, shopA, 50_000, '2026-06-10T10:00:00Z');
      await orderPaidAt(a.tenant.id, shopA, 30_000, '2026-06-01T10:00:00Z', 'cancelled');
      await orderPaidAt(a.tenant.id, shopA, 20_000, '2026-06-02T10:00:00Z', 'refunded');
      await orderPaidAt(a.tenant.id, shopA, 40_000, '2026-06-20T10:00:00Z'); // next period
      await orderPaidAt(a.tenant.id, shopA, 25_000, '2026-05-01T10:00:00Z'); // before the subscription
      const b = await subscribedTenant(stripe, 'Tenant B');
      await orderPaidAt(b.tenant.id, await shopOf(b.tenant.id), 900_000, '2026-06-01T10:00:00Z');

      const outcome = await send(webhook(stripe), renewalInvoice(a.customerId, 'in_a_june', '2026-06-15T12:00:00Z', a.subscriptionId));

      assert.deepEqual(outcome, { handled: true });
      assert.equal(stripe.items.length, 1);
      assert.equal(stripe.items[0]!.amountCents, 1_500);
      assert.equal(stripe.items[0]!.customerId, a.customerId);
      const ledger = await db.run(a.tenant.id, () => fees().list(10));
      assert.deepEqual(ledger.map((row) => [row.stripeInvoiceId, row.revenueCents, row.feeCents, row.feeBps, row.status]), [[inv('in_a_june'), 150_000, 1_500, 100, 'invoiced']]);
      assert.equal(ledger[0]!.periodStart.toISOString(), '2026-05-15T12:00:00.000Z');
      assert.equal(ledger[0]!.periodEnd.toISOString(), '2026-06-15T12:00:00.000Z');

      assert.equal((await db.run(b.tenant.id, () => fees().list(10))).length, 0, 'the other tenant is untouched');
      assert.equal((await db.run(b.tenant.id, () => new DrizzleRevenueRepository(db).paidRevenue({ start: at('2026-05-01T00:00:00Z'), end: at('2026-07-01T00:00:00Z') }))), 900_000);

      const paid: BillingEvent = { id: `evt_${randomUUID()}`, type: 'invoice.paid', object: { id: inv('in_a_june'), customer: a.customerId } };
      assert.deepEqual(await send(webhook(stripe), paid), { handled: true });
      assert.equal((await db.run(a.tenant.id, () => fees().list(10)))[0]!.status, 'paid');
    });

    it('never charges a fee on test orders: the renewal invoice bills the live orders only, and a period with only test orders is waived', async () => {
      const stripe = new FakeStripe();
      const a = await subscribedTenant(stripe, 'Fee Test Mode A');
      const shopA = await shopOf(a.tenant.id);
      await orderPaidAt(a.tenant.id, shopA, 100_000, '2026-05-20T10:00:00Z'); // live
      const sandbox = await orderPaidAt(a.tenant.id, shopA, 400_000, '2026-06-01T10:00:00Z'); // placed while the key was a sandbox key
      const sandboxRefunded = await orderPaidAt(a.tenant.id, shopA, 60_000, '2026-06-02T10:00:00Z', 'refunded');
      await db.run(a.tenant.id, () => db.tx.update(schema.orders).set({ isTest: true }).where(inArray(schema.orders.id, [sandbox.id, sandboxRefunded.id])));
      assert.equal(await db.run(a.tenant.id, () => new DrizzleRevenueRepository(db).paidRevenue({ start: at('2026-05-15T12:00:00Z'), end: at('2026-06-15T12:00:00Z') })), 100_000);

      assert.deepEqual(await send(webhook(stripe), renewalInvoice(a.customerId, 'in_mode_mixed', '2026-06-15T12:00:00Z', a.subscriptionId)), { handled: true });
      assert.equal(stripe.items.length, 1);
      assert.equal(stripe.items[0]!.amountCents, 1_000, '1% of the live 100.000, not of 500.000');
      const ledger = await db.run(a.tenant.id, () => fees().list(10));
      assert.deepEqual(ledger.map((row) => [row.revenueCents, row.feeCents, row.status]), [[100_000, 1_000, 'invoiced']]);

      const b = await subscribedTenant(stripe, 'Fee Test Mode B');
      const onlyTest = await orderPaidAt(b.tenant.id, await shopOf(b.tenant.id), 700_000, '2026-06-03T10:00:00Z');
      await db.run(b.tenant.id, () => db.tx.update(schema.orders).set({ isTest: true }).where(eq(schema.orders.id, onlyTest.id)));
      await send(webhook(stripe), renewalInvoice(b.customerId, 'in_mode_only_test', '2026-06-15T12:00:00Z', b.subscriptionId));
      assert.equal(stripe.items.length, 1, 'no invoice line for a tenant whose only paid orders are test orders');
      assert.deepEqual((await db.run(b.tenant.id, () => fees().list(10))).map((row) => [row.status, row.feeCents, row.revenueCents]), [['waived', 0, 0]]);
    });

    it('charges one fee per invoice however many times and however concurrently Stripe delivers it', async () => {
      const stripe = new FakeStripe();
      const a = await subscribedTenant(stripe);
      await orderPaidAt(a.tenant.id, await shopOf(a.tenant.id), 200_000, '2026-06-01T10:00:00Z');

      const same = renewalInvoice(a.customerId, 'in_race', '2026-06-15T12:00:00Z', a.subscriptionId);
      const sameEvent = await Promise.all(Array.from({ length: 4 }, () => send(webhook(stripe), same)));
      assert.equal(sameEvent.filter((outcome) => outcome.handled).length, 1);
      assert.deepEqual(sameEvent.filter((outcome) => !outcome.handled).map((outcome) => outcome.reason), ['duplicate', 'duplicate', 'duplicate']);

      const otherEvents = await Promise.all(Array.from({ length: 4 }, () => send(webhook(stripe), renewalInvoice(a.customerId, 'in_race', '2026-06-15T12:00:00Z', a.subscriptionId))));
      assert.ok(otherEvents.every((outcome) => !outcome.handled && outcome.reason === 'already_settled'));
      assert.equal(stripe.items.length, 1);
      assert.equal((await db.run(a.tenant.id, () => fees().list(10))).length, 1);
    });

    it('rolls everything back when Stripe fails, so the redelivered event is processed normally', async () => {
      const stripe = new FakeStripe();
      const a = await subscribedTenant(stripe);
      await orderPaidAt(a.tenant.id, await shopOf(a.tenant.id), 100_000, '2026-06-01T10:00:00Z');
      const event = renewalInvoice(a.customerId, 'in_retry', '2026-06-15T12:00:00Z', a.subscriptionId);

      stripe.failing = true;
      await assert.rejects(send(webhook(stripe), event), /stripe is down/);
      assert.equal((await db.run(a.tenant.id, () => fees().list(10))).length, 0);

      stripe.failing = false;
      assert.deepEqual(await send(webhook(stripe), event), { handled: true }, 'the failed attempt left no event record behind');
      assert.equal(stripe.items.length, 1);
    });

    it('includes a skipped period in the next renewal, then bills only what is new', async () => {
      const stripe = new FakeStripe();
      const a = await subscribedTenant(stripe);
      const shop = await shopOf(a.tenant.id);
      await orderPaidAt(a.tenant.id, shop, 100_000, '2026-06-01T10:00:00Z');
      await orderPaidAt(a.tenant.id, shop, 60_000, '2026-07-01T10:00:00Z');

      // June: the webhook never arrived. July: it did.
      stripe.subs.get(a.subscriptionId)!.currentPeriodEnd = at('2026-08-15T12:00:00Z');
      await send(webhook(stripe, at('2026-07-15T12:30:00Z')), renewalInvoice(a.customerId, 'in_july', '2026-07-15T12:00:00Z', a.subscriptionId));
      const [july] = await db.run(a.tenant.id, () => fees().list(10));
      assert.equal(july!.periodStart.toISOString(), '2026-05-15T12:00:00.000Z');
      assert.equal(july!.revenueCents, 160_000);

      await orderPaidAt(a.tenant.id, shop, 10_000, '2026-08-01T10:00:00Z');
      stripe.subs.get(a.subscriptionId)!.currentPeriodEnd = at('2026-09-15T12:00:00Z');
      await send(webhook(stripe, at('2026-08-15T12:30:00Z')), renewalInvoice(a.customerId, 'in_aug', '2026-08-15T12:00:00Z', a.subscriptionId));
      const august = (await db.run(a.tenant.id, () => fees().list(10))).find((row) => row.stripeInvoiceId === inv('in_aug'))!;
      assert.equal(august.periodStart.toISOString(), '2026-07-15T12:00:00.000Z');
      assert.equal(august.revenueCents, 10_000);
    });

    it('settles the last period on its own invoice when the subscription is cancelled, and only once', async () => {
      const stripe = new FakeStripe();
      const a = await subscribedTenant(stripe);
      const shop = await shopOf(a.tenant.id);
      await orderPaidAt(a.tenant.id, shop, 100_000, '2026-06-01T10:00:00Z');
      await send(webhook(stripe), renewalInvoice(a.customerId, 'in_june', '2026-06-15T12:00:00Z', a.subscriptionId));
      await orderPaidAt(a.tenant.id, shop, 300_000, '2026-06-20T10:00:00Z');
      await orderPaidAt(a.tenant.id, shop, 500_000, '2026-07-05T10:00:00Z'); // after the end

      Object.assign(stripe.subs.get(a.subscriptionId)!, { status: 'canceled', endedAt: at('2026-07-01T00:00:00Z') });
      const deleted: BillingEvent = { id: `evt_${randomUUID()}`, type: 'customer.subscription.deleted', object: { id: a.subscriptionId, customer: a.customerId } };
      assert.deepEqual(await send(webhook(stripe, at('2026-07-01T00:05:00Z')), deleted), { handled: true });
      await send(webhook(stripe, at('2026-07-01T00:06:00Z')), { ...deleted, id: `evt_${randomUUID()}` });

      assert.equal(stripe.settlements.length, 1);
      assert.equal(stripe.settlements[0]!.amountCents, 3_000);
      const subscription = await db.run(a.tenant.id, () => subscriptions().find());
      assert.equal(subscription!.status, 'canceled');
      assert.ok(subscription!.finalSettledAt);
      const ledger = await db.run(a.tenant.id, () => fees().list(10));
      assert.deepEqual(ledger.map((row) => [row.kind, row.revenueCents, row.feeCents]).sort(), [['final', 300_000, 3_000], ['renewal', 100_000, 1_000]]);
    });

    it('keeps subscriptions and the fee ledger invisible across tenants, resolving the customer only in the system scope', async () => {
      const stripe = new FakeStripe();
      const [a, b] = [await subscribedTenant(stripe, 'Tenant A'), await subscribedTenant(stripe, 'Tenant B')];
      await send(webhook(stripe), renewalInvoice(a.customerId, 'in_iso', '2026-06-15T12:00:00Z', a.subscriptionId));

      assert.equal((await pool.query('select count(*)::int as n from subscriptions')).rows[0].n, 0);
      assert.equal((await pool.query('select count(*)::int as n from billing_fee_periods')).rows[0].n, 0);
      assert.equal((await db.run(b.tenant.id, () => subscriptions().findByCustomerId(a.customerId))), null);
      assert.equal((await db.run(b.tenant.id, () => subscriptions().find()))!.stripeCustomerId, b.customerId);
      assert.equal((await db.runAsSystem(() => subscriptions().findByCustomerId(a.customerId)))!.tenantId, a.tenant.id);
      await assert.rejects(
        db.run(b.tenant.id, () =>
          db.tx.insert(schema.billingFeePeriods).values({
            tenantId: a.tenant.id, stripeInvoiceId: 'forged', kind: 'renewal', periodStart: at('2026-05-01T00:00:00Z'), periodEnd: at('2026-06-01T00:00:00Z'),
            revenueCents: 0, feeBps: 0, feeCents: 0, status: 'waived',
          }),
        ),
      );
    });

    it('rejects an unsigned webhook without touching the database', async () => {
      const stripe = new FakeStripe();
      const a = await subscribedTenant(stripe);
      const event = renewalInvoice(a.customerId, 'in_unsigned', '2026-06-15T12:00:00Z', a.subscriptionId);
      await assert.rejects(webhook(stripe).execute(Buffer.from(JSON.stringify(event)), 'forged'), UnauthenticatedError);
      assert.equal((await db.run(a.tenant.id, () => db.tx.select().from(schema.webhookEvents))).length, 0);
      assert.equal(stripe.items.length, 0);
    });

    describe('plan limits', () => {
      const entitlements = () => new PlanEntitlements(db, subscriptions(), new DrizzleUsageRepository(db), PLANS, new DrizzlePlanGrantRepository(db));
      const addStore = (tenantId: string) =>
        new CreateStore(db, new DrizzleStoreRepository(db), undefined, undefined, entitlements()).execute(tenantId, { name: 'Loja', slug: `l-${randomUUID().slice(0, 8)}` });
      const invite = (actor: Actor, email: string) => new InviteMember(db, memberships(), invitations(), undefined, undefined, entitlements()).execute(actor, { email, role: 'operator' });

      it('counts the AI usage from the database: agents and this month\'s AI replies', async () => {
        const tenant = await createTenant('AI limits');
        const store = await addStore(tenant.id);
        const usage = new DrizzleUsageRepository(db);
        const createAgent = (name: string) => new CreateAgent(db, new DrizzleAgentRepository(db), undefined, undefined, entitlements()).execute(tenant.id, { name });

        const agent = await createAgent('Sofia');
        await assert.rejects(createAgent('Bia'), (error: unknown) => error instanceof PlanLimitError && /Free plan allows 1 AI agent/.test(error.message));

        // A channel with a conversation: the agent's outgoing messages are the AI replies (customer and staff messages are not)
        const lastMonth = new Date(Date.now() - 40 * 24 * 60 * 60_000);
        await db.run(tenant.id, async () => {
          const [channel] = await db.tx
            .insert(schema.channels)
            .values({ tenantId: tenant.id, storeId: store.id, name: 'Vendas', provider: 'evolution', integration: 'baileys', instanceName: `ch-${randomUUID().slice(0, 12)}`, webhookSecretHash: 'x', agentId: agent.id })
            .returning();
          const [conversation] = await db.tx.insert(schema.conversations).values({ tenantId: tenant.id, channelId: channel!.id, contactPhone: '5511999990000' }).returning();
          const message = (direction: 'in' | 'out', sender: 'contact' | 'agent' | 'staff', createdAt = new Date()) =>
            ({ tenantId: tenant.id, conversationId: conversation!.id, direction, sender, body: 'oi', createdAt });
          await db.tx.insert(schema.messages).values([message('in', 'contact'), message('out', 'agent'), message('out', 'staff'), message('out', 'agent', lastMonth)]);
        });

        const monthStart = usageMonthStart(new Date());
        assert.deepEqual(await db.run(tenant.id, async () => [await usage.countChannels(), await usage.countAgents(), await usage.countAgentReplies(monthStart)]), [1, 1, 1]);
        assert.equal(await entitlements().aiRepliesAvailable(tenant.id), true, '1 of 2 used');

        await db.run(tenant.id, async () => {
          const [conversation] = await db.tx.select().from(schema.conversations);
          await db.tx.insert(schema.messages).values({ tenantId: tenant.id, conversationId: conversation!.id, direction: 'out', sender: 'agent', body: 'de novo' });
        });
        assert.equal(await entitlements().aiRepliesAvailable(tenant.id), false, '2 of 2 used');

        const overview = await new GetBillingOverview(true, db, subscriptions(), fees(), new DrizzleRevenueRepository(db), usage, PLANS, new DrizzlePlanGrantRepository(db)).execute(tenant.id);
        assert.deepEqual(overview.usage, { stores: 1, members: 1, channels: 1, agents: 1, aiReplies: 2 });
      });

      it('lets a tenant without a subscription create only what the default plan allows, even concurrently', async () => {
        const tenant = await createTenant('Free tenant');
        const attempts = await Promise.allSettled(Array.from({ length: 4 }, () => addStore(tenant.id)));
        assert.equal(attempts.filter((attempt) => attempt.status === 'fulfilled').length, 1);
        for (const attempt of attempts) if (attempt.status === 'rejected') assert.ok(attempt.reason instanceof PlanLimitError);
        assert.equal((await new ListStores(db, new DrizzleStoreRepository(db)).execute(tenant.id)).length, 1);
      });

      it('raises the limit with a paid plan and never deletes anything on downgrade', async () => {
        const stripe = new FakeStripe();
        const { tenant } = await subscribedTenant(stripe);
        for (let i = 0; i < 3; i += 1) await addStore(tenant.id);

        await db.run(tenant.id, async () => {
          const current = (await subscriptions().find())!;
          await subscriptions().update({ ...current, status: 'canceled', updatedAt: new Date() });
        });
        await assert.rejects(addStore(tenant.id), PlanLimitError);
        assert.equal((await new ListStores(db, new DrizzleStoreRepository(db)).execute(tenant.id)).length, 3, 'existing stores stay');

        await db.run(tenant.id, async () => {
          const current = (await subscriptions().find())!;
          await subscriptions().update({ ...current, status: 'past_due', updatedAt: new Date() });
        });
        await addStore(tenant.id);
      });

      it('counts members and pending invitations against the plan, serializing concurrent invitations', async () => {
        const tenant = await createTenant('Team limit');
        const owner = actorOf(tenant, tenant.owner);
        const attempts = await Promise.allSettled(Array.from({ length: 4 }, (_, i) => invite(owner, `p${i}@example.com`)));
        assert.equal(attempts.filter((attempt) => attempt.status === 'fulfilled').length, 1, 'Free allows 2: the owner and one invitation');
        for (const attempt of attempts) if (attempt.status === 'rejected') assert.ok(attempt.reason instanceof PlanLimitError);

        const [pending] = await new ListInvitations(db, invitations()).execute(owner);
        await invite(owner, pending!.email); // re-inviting replaces the pending one: it does not take a second seat
        await assert.rejects(invite(owner, 'another@example.com'), PlanLimitError);
        await new RevokeInvitation(db, invitations()).execute(owner, (await new ListInvitations(db, invitations()).execute(owner))[0]!.id);
        await invite(owner, 'another@example.com');
      });
    });

    it('creates one Stripe customer per tenant even when checkouts start concurrently', async () => {
      const stripe = new FakeStripe();
      const tenant = await createTenant('Checkout');
      const tenants = new DrizzleTenantNames(db);
      const urls = { success: 'https://app/ok', cancel: 'https://app/no', return: 'https://app/billing' };
      const start = () => new StartCheckout(stripe.gateway, db, subscriptions(), tenants, PLANS, urls).execute(tenant.id, { planKey: 'pro', billingEmail: 'dono@example.com' });

      await Promise.all([start(), start(), start()]);
      const customerIds = new Set(stripe.checkouts.map((checkout) => checkout.customerId));
      assert.equal(customerIds.size, 1, 'every session uses the stored customer');
      const row = await db.run(tenant.id, () => subscriptions().find());
      assert.deepEqual([row!.status, [...customerIds][0] === row!.stripeCustomerId], ['none', true]);

      const overview = await new GetBillingOverview(true, db, subscriptions(), fees(), new DrizzleRevenueRepository(db), new DrizzleUsageRepository(db), PLANS, new DrizzlePlanGrantRepository(db)).execute(tenant.id);
      assert.equal(overview.currentPlan.key, 'free');
      assert.deepEqual(overview.usage, { stores: 0, members: 1, channels: 0, agents: 0, aiReplies: 0 });
      assert.equal(overview.upcomingFee, null);
    });
  });
});
