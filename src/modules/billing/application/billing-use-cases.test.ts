import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { BusinessRuleError, PlanLimitError, UnauthenticatedError, ValidationError } from '../../../shared/domain/errors';
import type { FeeWindow } from '../domain/fees';
import type { PlanGrant } from '../domain/plan-grant';
import type { Subscription } from '../domain/subscription';
import { limitsFixture, priceFixture, testCatalog } from '../infrastructure/testing/in-memory-plans';
import { GetBillingOverview, HandleStripeWebhook, StartCheckout } from './billing-use-cases';
import { AllowAllEntitlements, PlanEntitlements } from './entitlements';
import {
  InvoiceNotEditableError,
  type BillingEvent,
  type BillingGateway,
  type FeePeriod,
  type StripeSubscriptionView,
} from './ports';

const TENANT = '11111111-1111-4111-8111-111111111111';
const CUSTOMER = 'cus_1';
const d = (iso: string) => new Date(iso);

const grantFixture = (planKey: string, overrides: Partial<PlanGrant> = {}): PlanGrant => ({
  id: '33333333-3333-4333-8333-333333333333',
  tenantId: TENANT,
  planKey,
  reason: 'Parceria',
  grantedBy: 'user_admin',
  startsAt: d('2026-07-01T00:00:00Z'),
  expiresAt: null,
  revokedAt: null,
  revokedBy: null,
  createdAt: d('2026-07-01T00:00:00Z'),
  ...overrides,
});


const runner = {
  run: <T>(_tenantId: string, work: () => Promise<T>) => work(),
  runAsUser: <T>(_userId: string, work: () => Promise<T>) => work(),
  runAsSystem: <T>(work: () => Promise<T>) => work(),
};

class World {
  planStore = testCatalog();
  catalog = this.planStore.catalog;
  subscription: Subscription | null = null;
  grant: PlanGrant | null = null;
  ledger: FeePeriod[] = [];
  eventIds = new Set<string>();
  stripe = new Map<string, StripeSubscriptionView>();
  paidOrders: { paidAt: Date; totalCents: number }[] = [];
  invoiceItems: Parameters<BillingGateway['addInvoiceItem']>[0][] = [];
  settlements: Parameters<BillingGateway['createSettlementInvoice']>[0][] = [];
  cancelled: string[] = [];
  trialsEnded: string[] = [];
  customersCreated = 0;
  checkouts: Parameters<BillingGateway['createCheckoutSession']>[0][] = [];
  invoicesFinalized = new Set<string>();
  logs: string[] = [];
  now = d('2026-07-20T12:00:00Z');
  stores = 0;
  members = 1;
  pendingInvitations = 0;
  channels = 0;
  agents = 0;
  agentReplies = 0;
  /** The `since` the monthly count was asked for, to check the window. */
  monthlySince: { replies: Date | null } = { replies: null };

  gateway: BillingGateway = {
    createCustomer: async () => ({ id: `cus_new_${++this.customersCreated}` }),
    createCheckoutSession: async (input) => {
      this.checkouts.push(input);
      return { url: 'https://checkout.stripe.test/session' };
    },
    createPortalSession: async () => ({ url: 'https://billing.stripe.test/portal' }),
    getSubscription: async (id) => {
      const view = this.stripe.get(id);
      if (!view) throw new Error(`unknown subscription ${id}`);
      return view;
    },
    cancelSubscription: async (id) => {
      const view = this.stripe.get(id);
      if (!view) throw new Error(`unknown subscription ${id}`);
      this.cancelled.push(id);
      this.stripe.set(id, { ...view, status: 'canceled', endedAt: this.now, cancelAtPeriodEnd: false });
    },
    endTrial: async (id) => {
      const view = this.stripe.get(id);
      if (!view) throw new Error(`unknown subscription ${id}`);
      this.trialsEnded.push(id);
      this.stripe.set(id, { ...view, status: 'active' });
    },
    addInvoiceItem: async (input) => {
      if (this.invoicesFinalized.has(input.invoiceId)) throw new InvoiceNotEditableError();
      this.invoiceItems.push(input);
      return { id: `ii_${this.invoiceItems.length}` };
    },
    createSettlementInvoice: async (input) => {
      this.settlements.push(input);
      return { invoiceId: `in_final_${this.settlements.length}` };
    },
    createProduct: async () => ({ id: 'prod_unused' }),
    createPrice: async () => ({ id: 'price_unused' }),
    getPrice: async () => null,
    deactivatePrice: async () => undefined,
    allowPriceInPortal: async () => 'manual',
  };

  subscriptions = {
    find: async () => this.subscription,
    findForUpdate: async () => this.subscription,
    insertIfAbsent: async (subscription: Subscription) => {
      this.subscription ??= subscription;
    },
    update: async (subscription: Subscription) => {
      this.subscription = subscription;
    },
    findByCustomerId: async (customerId: string) => (this.subscription?.stripeCustomerId === customerId ? this.subscription : null),
  };

  grants = {
    findOpen: async () => (this.grant && !this.grant.revokedAt ? this.grant : null),
    list: async () => (this.grant ? [this.grant] : []),
    insert: async (grant: PlanGrant) => {
      this.grant = grant;
    },
    close: async () => false,
  };

  fees = {
    exists: async (key: string) => this.ledger.some((row) => row.stripeInvoiceId === key),
    insert: async (period: FeePeriod) => {
      this.ledger.push(period);
    },
    lastPeriodEnd: async () => this.ledger.reduce<Date | null>((latest, row) => (!latest || row.periodEnd > latest ? row.periodEnd : latest), null),
    markPaid: async (key: string) => {
      const row = this.ledger.find((entry) => entry.stripeInvoiceId === key && entry.status === 'invoiced');
      if (row) row.status = 'paid';
      return Boolean(row);
    },
    list: async () => [...this.ledger],
  };

  revenue = {
    paidRevenue: async (window: FeeWindow) =>
      this.paidOrders.filter((order) => order.paidAt >= window.start && order.paidAt < window.end).reduce((sum, order) => sum + order.totalCents, 0),
  };

  events = {
    recordIfNew: async (_provider: string, eventId: string) => {
      if (this.eventIds.has(eventId)) return false;
      this.eventIds.add(eventId);
      return true;
    },
  };

  usage = {
    lockTenant: async () => undefined,
    countStores: async () => this.stores,
    countMembers: async () => this.members,
    countPendingInvitations: async () => this.pendingInvitations,
    countChannels: async () => this.channels,
    countAgents: async () => this.agents,
    countAgentReplies: async (since: Date) => {
      this.monthlySince.replies = since;
      return this.agentReplies;
    },
  };

  verifier = {
    verify: (rawBody: Buffer, signature: string | undefined): BillingEvent => {
      if (signature !== 'valid') throw new UnauthenticatedError('Invalid Stripe signature');
      return JSON.parse(rawBody.toString('utf8')) as BillingEvent;
    },
  };

  handler() {
    return new HandleStripeWebhook(
      this.verifier,
      this.gateway,
      runner,
      this.subscriptions,
      this.fees,
      this.revenue,
      this.events,
      this.catalog,
      (message) => this.logs.push(message),
      { newId: () => `fee-${this.ledger.length + 1}`, now: () => this.now },
    );
  }

  send(event: BillingEvent, signature = 'valid') {
    return this.handler().execute(Buffer.from(JSON.stringify(event)), signature);
  }

  /** A tenant subscribed to Pro on May 15 whose renewal falls on June 15. */
  subscribeToPro(overrides: Partial<StripeSubscriptionView> = {}) {
    const view: StripeSubscriptionView = {
      id: 'sub_1',
      customerId: CUSTOMER,
      status: 'active',
      priceId: 'price_pro',
      currency: 'brl',
      startedAt: d('2026-05-15T12:00:00Z'),
      currentPeriodStart: d('2026-05-15T12:00:00Z'),
      currentPeriodEnd: d('2026-06-15T12:00:00Z'),
      cancelAtPeriodEnd: false,
      endedAt: null,
      ...overrides,
    };
    this.stripe.set(view.id, view);
    this.subscription = {
      id: 's1',
      tenantId: TENANT,
      stripeCustomerId: CUSTOMER,
      stripeSubscriptionId: view.id,
      planKey: 'pro',
      stripePriceId: 'price_pro',
      status: view.status,
      currency: 'brl',
      startedAt: view.startedAt,
      currentPeriodStart: view.currentPeriodStart,
      currentPeriodEnd: view.currentPeriodEnd,
      cancelAtPeriodEnd: false,
      finalSettledAt: null,
      createdAt: d('2026-05-15T12:00:00Z'),
      updatedAt: d('2026-05-15T12:00:00Z'),
    };
    return view;
  }
}

let eventCounter = 0;
const invoiceCreated = (invoiceId: string, periodEnd: string, extra: Record<string, unknown> = {}): BillingEvent => ({
  id: `evt_${++eventCounter}`,
  type: 'invoice.created',
  object: {
    id: invoiceId,
    customer: CUSTOMER,
    billing_reason: 'subscription_cycle',
    currency: 'brl',
    period_end: Math.floor(d(periodEnd).getTime() / 1000),
    parent: { subscription_details: { subscription: 'sub_1' } },
    ...extra,
  },
});
const subscriptionEvent = (type: string, id = 'sub_1'): BillingEvent => ({ id: `evt_${++eventCounter}`, type, object: { id, customer: CUSTOMER } });

describe('revenue fee on the renewal invoice', () => {
  let world: World;
  beforeEach(() => {
    world = new World();
    world.subscribeToPro();
    world.paidOrders = [
      { paidAt: d('2026-05-20T10:00:00Z'), totalCents: 1_000_000 },
      { paidAt: d('2026-06-10T10:00:00Z'), totalCents: 234_567 },
      { paidAt: d('2026-06-16T10:00:00Z'), totalCents: 999_999 }, // after the renewal: belongs to the next window
      { paidAt: d('2026-05-14T10:00:00Z'), totalCents: 777_777 }, // before the subscription started
    ];
  });

  it('adds one line to the renewal invoice with the percentage of the revenue of the period', async () => {
    const outcome = await world.send(invoiceCreated('in_june', '2026-06-15T12:00:00Z'));

    assert.deepEqual(outcome, { handled: true });
    assert.equal(world.invoiceItems.length, 1);
    const [item] = world.invoiceItems;
    assert.equal(item!.invoiceId, 'in_june');
    assert.equal(item!.customerId, CUSTOMER);
    assert.equal(item!.amountCents, 12_345); // floor(1 234 567 * 1%)
    assert.equal(item!.currency, 'brl');
    assert.equal(item!.idempotencyKey, 'fee:in_june');
    assert.match(item!.description, /1%/);
    assert.deepEqual(world.ledger.map((row) => [row.stripeInvoiceId, row.revenueCents, row.feeCents, row.feeBps, row.status, row.kind]), [
      ['in_june', 1_234_567, 12_345, 100, 'invoiced', 'renewal'],
    ]);
    assert.equal(world.ledger[0]!.periodStart.toISOString(), '2026-05-15T12:00:00.000Z');
    assert.equal(world.ledger[0]!.periodEnd.toISOString(), '2026-06-15T12:00:00.000Z');
  });

  it('charges nothing twice for the same invoice, even for a different event', async () => {
    await world.send(invoiceCreated('in_june', '2026-06-15T12:00:00Z'));
    const again = await world.send(invoiceCreated('in_june', '2026-06-15T12:00:00Z'));

    assert.deepEqual(again, { handled: false, reason: 'already_settled' });
    assert.equal(world.invoiceItems.length, 1);
    assert.equal(world.ledger.length, 1);
  });

  it('ignores the redelivery of an event it already processed', async () => {
    const event = invoiceCreated('in_june', '2026-06-15T12:00:00Z');
    await world.send(event);
    assert.deepEqual(await world.send(event), { handled: false, reason: 'duplicate' });
    assert.equal(world.invoiceItems.length, 1);
  });

  it('does not charge a fee on the first invoice, which only carries the subscription', async () => {
    const outcome = await world.send(invoiceCreated('in_first', '2026-05-15T12:00:00Z', { billing_reason: 'subscription_create' }));
    assert.deepEqual(outcome, { handled: false, reason: 'not_a_renewal' });
    assert.equal(world.invoiceItems.length, 0);
    assert.equal(world.ledger.length, 0);
  });

  it('starts the next window where the previous one ended', async () => {
    await world.send(invoiceCreated('in_june', '2026-06-15T12:00:00Z'));
    world.paidOrders.push({ paidAt: d('2026-07-01T10:00:00Z'), totalCents: 500_000 });
    world.now = d('2026-07-15T12:30:00Z');
    world.stripe.get('sub_1')!.currentPeriodEnd = d('2026-08-15T12:00:00Z');
    await world.send(invoiceCreated('in_july', '2026-07-15T12:00:00Z'));

    const july = world.ledger.find((row) => row.stripeInvoiceId === 'in_july')!;
    assert.equal(july.periodStart.toISOString(), '2026-06-15T12:00:00.000Z');
    assert.equal(july.revenueCents, 999_999 + 500_000); // the June 16 order counts now, and only now
    assert.equal(july.feeCents, 14_999);
  });

  it('records a zero-revenue period as waived without touching the invoice', async () => {
    world.paidOrders = [];
    const outcome = await world.send(invoiceCreated('in_june', '2026-06-15T12:00:00Z'));

    assert.deepEqual(outcome, { handled: true });
    assert.equal(world.invoiceItems.length, 0);
    assert.deepEqual(world.ledger.map((row) => [row.status, row.feeCents, row.revenueCents]), [['waived', 0, 0]]);
  });

  it('uses the rate of the plan in force when the invoice is created', async () => {
    world.stripe.get('sub_1')!.priceId = 'price_scale'; // upgraded in the portal before the renewal
    await world.send(invoiceCreated('in_june', '2026-06-15T12:00:00Z'));

    assert.equal(world.ledger[0]!.feeBps, 50);
    assert.equal(world.invoiceItems[0]!.amountCents, 6_172); // floor(1 234 567 * 0.5%)
    assert.equal(world.subscription!.planKey, 'scale');
  });

  it('carries the period over to the next renewal when the invoice can no longer be edited', async () => {
    world.invoicesFinalized.add('in_june');
    const outcome = await world.send(invoiceCreated('in_june', '2026-06-15T12:00:00Z'));

    assert.deepEqual(outcome, { handled: false, reason: 'invoice_not_editable' });
    assert.equal(world.ledger.length, 0);
    assert.equal(world.logs.length, 1);

    world.stripe.get('sub_1')!.currentPeriodEnd = d('2026-08-15T12:00:00Z');
    world.now = d('2026-07-15T12:30:00Z');
    await world.send(invoiceCreated('in_july', '2026-07-15T12:00:00Z'));
    const july = world.ledger[0]!;
    assert.equal(july.periodStart.toISOString(), '2026-05-15T12:00:00.000Z', 'June is included in July');
    assert.equal(july.revenueCents, 1_234_567 + 999_999);
  });

  it('refuses to charge in a currency other than BRL', async () => {
    world.stripe.get('sub_1')!.currency = 'usd';
    const outcome = await world.send(invoiceCreated('in_june', '2026-06-15T12:00:00Z', { currency: 'usd' }));

    assert.deepEqual(outcome, { handled: false, reason: 'unsupported_currency' });
    assert.equal(world.invoiceItems.length, 0);
    assert.equal(world.ledger.length, 0);
  });

  it('retries cleanly when Stripe fails: nothing is recorded and the event can be processed again', async () => {
    const original = world.gateway.addInvoiceItem;
    world.gateway.addInvoiceItem = async () => {
      throw new Error('stripe is down');
    };
    const event = invoiceCreated('in_june', '2026-06-15T12:00:00Z');
    await assert.rejects(world.send(event), /stripe is down/);
    assert.equal(world.ledger.length, 0);

    // a real transaction would also roll back the event record
    world.eventIds.clear();
    world.gateway.addInvoiceItem = original;
    assert.deepEqual(await world.send(event), { handled: true });
    assert.equal(world.ledger.length, 1);
  });

  it('marks the fee as paid when the invoice is paid, and ignores invoices without a fee', async () => {
    await world.send(invoiceCreated('in_june', '2026-06-15T12:00:00Z'));
    const paid = (invoice: Record<string, unknown>): BillingEvent => ({ id: `evt_${++eventCounter}`, type: 'invoice.paid', object: { customer: CUSTOMER, ...invoice } });

    assert.deepEqual(await world.send(paid({ id: 'in_june' })), { handled: true });
    assert.equal(world.ledger[0]!.status, 'paid');
    assert.deepEqual(await world.send(paid({ id: 'in_other' })), { handled: false, reason: 'no_fee_on_invoice' });
  });
});

describe('final settlement after the subscription ends', () => {
  let world: World;
  beforeEach(() => {
    world = new World();
    world.subscribeToPro({ status: 'canceled', endedAt: d('2026-07-02T12:00:00Z'), currentPeriodEnd: d('2026-07-15T12:00:00Z') });
    world.subscription!.status = 'active';
    world.ledger.push({
      id: 'l1',
      tenantId: TENANT,
      stripeInvoiceId: 'in_june',
      kind: 'renewal',
      periodStart: d('2026-05-15T12:00:00Z'),
      periodEnd: d('2026-06-15T12:00:00Z'),
      revenueCents: 1,
      feeBps: 100,
      feeCents: 0,
      currency: 'brl',
      status: 'waived',
      stripeInvoiceItemId: null,
      createdAt: d('2026-06-15T12:00:00Z'),
      updatedAt: d('2026-06-15T12:00:00Z'),
    });
    world.paidOrders = [
      { paidAt: d('2026-06-20T10:00:00Z'), totalCents: 300_000 },
      { paidAt: d('2026-07-01T10:00:00Z'), totalCents: 200_000 },
      { paidAt: d('2026-07-03T10:00:00Z'), totalCents: 900_000 }, // after the subscription ended: not billed
    ];
  });

  it('bills the revenue since the last renewal on its own invoice, once, at the rate of the plan that ended', async () => {
    const outcome = await world.send(subscriptionEvent('customer.subscription.deleted'));

    assert.deepEqual(outcome, { handled: true });
    assert.equal(world.settlements.length, 1);
    assert.equal(world.settlements[0]!.amountCents, 5_000); // 1% of 500 000
    assert.equal(world.settlements[0]!.ledgerKey, 'final:sub_1');
    assert.equal(world.subscription!.status, 'canceled');
    assert.ok(world.subscription!.finalSettledAt);
    const row = world.ledger.find((entry) => entry.stripeInvoiceId === 'final:sub_1')!;
    assert.deepEqual([row.kind, row.status, row.revenueCents, row.feeBps], ['final', 'invoiced', 500_000, 100]);

    await world.send(subscriptionEvent('customer.subscription.updated'));
    assert.equal(world.settlements.length, 1, 'later events about the same subscription do not bill again');
  });

  it('marks the final ledger entry as paid through the invoice metadata', async () => {
    await world.send(subscriptionEvent('customer.subscription.deleted'));
    const paid: BillingEvent = { id: 'evt_paid_final', type: 'invoice.paid', object: { id: 'in_final_1', customer: CUSTOMER, metadata: { ledger_key: 'final:sub_1' } } };
    assert.deepEqual(await world.send(paid), { handled: true });
    assert.equal(world.ledger.find((entry) => entry.stripeInvoiceId === 'final:sub_1')!.status, 'paid');
  });

  it('settles with nothing to charge when no revenue came in', async () => {
    world.paidOrders = [];
    await world.send(subscriptionEvent('customer.subscription.deleted'));
    assert.equal(world.settlements.length, 0);
    assert.equal(world.ledger.find((entry) => entry.stripeInvoiceId === 'final:sub_1')!.status, 'waived');
  });
});

describe('closing the subscription for a tenant deletion', () => {
  it('cancels now and bills the revenue since the last renewal through the final settlement, once', async () => {
    const world = new World();
    world.subscribeToPro();
    world.now = d('2026-06-10T12:00:00Z');
    world.paidOrders = [{ paidAt: d('2026-06-01T10:00:00Z'), totalCents: 300_000 }];

    assert.equal(await world.handler().closeForDeletion(TENANT), 'canceled');
    assert.deepEqual(world.cancelled, ['sub_1']);
    assert.equal(world.subscription!.status, 'canceled');
    assert.deepEqual(world.settlements.map((settlement) => [settlement.ledgerKey, settlement.amountCents]), [['final:sub_1', 3_000]]);

    assert.equal(await world.handler().closeForDeletion(TENANT), 'canceled', 'a retry is harmless');
    assert.deepEqual(world.cancelled, ['sub_1'], 'an ended subscription is not cancelled again');
    assert.equal(world.settlements.length, 1, 'nor billed again');
  });

  it('has nothing to do for a tenant that never subscribed', async () => {
    const world = new World();
    assert.equal(await world.handler().closeForDeletion(TENANT), 'none');
    assert.deepEqual([world.cancelled, world.settlements], [[], []]);
  });
});

describe('subscription sync', () => {
  let world: World;
  beforeEach(() => {
    world = new World();
  });

  it('rejects an event with a bad signature before touching anything', async () => {
    world.subscribeToPro();
    await assert.rejects(world.send(subscriptionEvent('customer.subscription.updated'), 'forged'), UnauthenticatedError);
    assert.equal(world.eventIds.size, 0);
  });

  it('ignores events of customers it does not know and events it does not handle', async () => {
    world.subscribeToPro();
    const stranger: BillingEvent = { id: 'evt_x', type: 'customer.subscription.updated', object: { id: 'sub_x', customer: 'cus_other' } };
    assert.deepEqual(await world.send(stranger), { handled: false, reason: 'unknown_customer' });
    assert.deepEqual(await world.send({ id: 'evt_y', type: 'charge.succeeded', object: { customer: CUSTOMER } }), { handled: false, reason: 'ignored_event' });
  });

  it('links the subscription after checkout and resolves the plan from the price', async () => {
    world.subscription = {
      id: 's1',
      tenantId: TENANT,
      stripeCustomerId: CUSTOMER,
      stripeSubscriptionId: null,
      planKey: null,
      stripePriceId: null,
      status: 'none',
      currency: null,
      startedAt: null,
      currentPeriodStart: null,
      currentPeriodEnd: null,
      cancelAtPeriodEnd: false,
      finalSettledAt: null,
      createdAt: d('2026-05-15T12:00:00Z'),
      updatedAt: d('2026-05-15T12:00:00Z'),
    };
    world.stripe.set('sub_1', {
      id: 'sub_1',
      customerId: CUSTOMER,
      status: 'trialing',
      priceId: 'price_pro',
      currency: 'brl',
      startedAt: d('2026-05-15T12:00:00Z'),
      currentPeriodStart: d('2026-05-15T12:00:00Z'),
      currentPeriodEnd: d('2026-05-22T12:00:00Z'),
      cancelAtPeriodEnd: false,
      endedAt: null,
    });

    const completed: BillingEvent = { id: 'evt_co', type: 'checkout.session.completed', object: { customer: CUSTOMER, subscription: 'sub_1' } };
    assert.deepEqual(await world.send(completed), { handled: true });
    const linked = world.subscription;
    assert.deepEqual(
      [linked.stripeSubscriptionId, linked.planKey, linked.stripePriceId, linked.status, linked.startedAt?.toISOString()],
      ['sub_1', 'pro', 'price_pro', 'trialing', '2026-05-15T12:00:00.000Z'],
    );
  });

  it('ends the trial when the tenant switches plan, so a cheap trial cannot run a bigger plan for free', async () => {
    const view = world.subscribeToPro({ status: 'trialing' });
    world.stripe.set('sub_1', { ...view, priceId: 'price_scale' });

    assert.deepEqual(await world.send(subscriptionEvent('customer.subscription.updated')), { handled: true });
    assert.deepEqual(world.trialsEnded, ['sub_1']);
    assert.deepEqual([world.subscription!.planKey, world.subscription!.stripePriceId, world.subscription!.status], ['scale', 'price_scale', 'active']);
    assert.ok(world.logs.some((message) => /trial of sub_1 ended early/.test(message)));
  });

  it('leaves a trial alone while the plan is the same, and never touches a subscription that already pays', async () => {
    world.subscribeToPro({ status: 'trialing' });
    await world.send(subscriptionEvent('customer.subscription.updated'));
    assert.deepEqual(world.trialsEnded, []);

    const paying = new World();
    const active = paying.subscribeToPro();
    paying.stripe.set('sub_1', { ...active, priceId: 'price_scale' });
    await paying.send(subscriptionEvent('customer.subscription.updated'));
    assert.deepEqual(paying.trialsEnded, []);
    assert.equal(paying.subscription!.planKey, 'scale');
  });

  it('follows a cancellation scheduled for the end of the period', async () => {
    const view = world.subscribeToPro();
    view.cancelAtPeriodEnd = true;
    await world.send(subscriptionEvent('customer.subscription.updated'));
    assert.equal(world.subscription!.cancelAtPeriodEnd, true);
    assert.equal(world.subscription!.status, 'active');
  });

  it('does not let a late event of an older ended subscription replace the current one', async () => {
    world.subscribeToPro();
    world.stripe.set('sub_old', { ...world.stripe.get('sub_1')!, id: 'sub_old', status: 'canceled', endedAt: d('2026-04-01T00:00:00Z') });
    const outcome = await world.send(subscriptionEvent('customer.subscription.deleted', 'sub_old'));

    assert.deepEqual(outcome, { handled: false, reason: 'stale_subscription' });
    assert.equal(world.subscription!.stripeSubscriptionId, 'sub_1');
    assert.equal(world.settlements.length, 0);
  });

  it('starts counting revenue from the new subscription when a returning customer subscribes again', async () => {
    world.subscribeToPro({ status: 'canceled', endedAt: d('2026-06-01T00:00:00Z') });
    world.subscription!.finalSettledAt = d('2026-06-01T00:00:00Z');
    world.subscription!.status = 'canceled';
    const view: StripeSubscriptionView = { ...world.stripe.get('sub_1')!, id: 'sub_2', status: 'active', endedAt: null, startedAt: d('2026-09-01T12:00:00Z') };
    world.stripe.set('sub_2', view);

    await world.send(subscriptionEvent('customer.subscription.created', 'sub_2'));
    assert.deepEqual(
      [world.subscription!.stripeSubscriptionId, world.subscription!.status, world.subscription!.startedAt?.toISOString(), world.subscription!.finalSettledAt],
      ['sub_2', 'active', '2026-09-01T12:00:00.000Z', null],
    );
  });
});

describe('plan entitlements', () => {
  const world = () => new World();
  const entitlements = (w: World) => new PlanEntitlements(runner, w.subscriptions, w.usage, w.catalog, w.grants, () => w.now);

  it('limits stores by the plan, with the default plan for tenants without a paid subscription', async () => {
    const w = world();
    w.stores = 0;
    await entitlements(w).assertCanAddStore(TENANT);
    w.stores = 1;
    await assert.rejects(entitlements(w).assertCanAddStore(TENANT), (error: unknown) => error instanceof PlanLimitError && /Free plan allows 1 store/.test(error.message));
  });

  it('limits WhatsApp numbers and AI agents by the plan', async () => {
    const w = world();
    w.planStore.repository.plans.find((plan) => plan.isDefault)!.limits = limitsFixture({ channels: 1, agents: 2 });
    w.catalog.invalidate();

    w.channels = 0;
    w.agents = 1;
    await entitlements(w).assertCanAddChannel(TENANT);
    await entitlements(w).assertCanAddAgent(TENANT);

    w.channels = 1;
    w.agents = 2;
    await assert.rejects(entitlements(w).assertCanAddChannel(TENANT), (error: unknown) => error instanceof PlanLimitError && /Free plan allows 1 WhatsApp number/.test(error.message));
    await assert.rejects(entitlements(w).assertCanAddAgent(TENANT), (error: unknown) => error instanceof PlanLimitError && /Free plan allows 2 AI agents/.test(error.message));
  });

  it('counts AI replies per calendar month in Brazil (UTC-3)', async () => {
    const w = world();
    w.planStore.repository.plans.find((plan) => plan.isDefault)!.limits = limitsFixture({ aiRepliesPerMonth: 100 });
    w.catalog.invalidate();
    // Still July 31st in Brazil: the window is July's, not August's
    w.now = d('2026-08-01T01:00:00Z');

    w.agentReplies = 99;
    assert.equal(await entitlements(w).aiRepliesAvailable(TENANT), true);
    assert.equal(w.monthlySince.replies?.toISOString(), '2026-07-01T03:00:00.000Z');
    w.agentReplies = 100;
    assert.equal(await entitlements(w).aiRepliesAvailable(TENANT), false);

    // August 1st 00:00 in Brazil: the counters start over
    w.now = d('2026-08-01T03:00:00Z');
    await entitlements(w).aiRepliesAvailable(TENANT);
    assert.equal(w.monthlySince.replies?.toISOString(), '2026-08-01T03:00:00.000Z');
  });

  it('never limits channels, agents or AI replies on an unlimited plan or with billing off', async () => {
    const w = world();
    w.subscribeToPro();
    w.subscription!.planKey = 'scale';
    w.channels = w.agents = w.agentReplies = 1_000_000;
    for (const checker of [entitlements(w), new AllowAllEntitlements()]) {
      await checker.assertCanAddChannel(TENANT);
      await checker.assertCanAddAgent(TENANT);
      assert.equal(await checker.aiRepliesAvailable(TENANT), true);
    }
  });

  it('raises the limits with an active paid plan and removes them when the plan is unlimited', async () => {
    const w = world();
    w.subscribeToPro();
    w.stores = 4;
    await entitlements(w).assertCanAddStore(TENANT);
    w.stores = 5;
    await assert.rejects(entitlements(w).assertCanAddStore(TENANT), PlanLimitError);

    w.subscription!.planKey = 'scale';
    w.stores = 500;
    await entitlements(w).assertCanAddStore(TENANT);
  });

  it('keeps the paid plan while the payment is being retried (past_due) but not after cancellation', async () => {
    const w = world();
    w.subscribeToPro();
    w.stores = 3;
    w.subscription!.status = 'past_due';
    await entitlements(w).assertCanAddStore(TENANT);
    w.subscription!.status = 'canceled';
    await assert.rejects(entitlements(w).assertCanAddStore(TENANT), PlanLimitError);
  });

  it('counts pending invitations as taken seats', async () => {
    const w = world();
    w.members = 1;
    w.pendingInvitations = 0;
    await entitlements(w).assertCanAddMember(TENANT);
    w.pendingInvitations = 1; // Free allows 2: one member + one invitation
    await assert.rejects(entitlements(w).assertCanAddMember(TENANT), (error: unknown) => error instanceof PlanLimitError && /2 team members/.test(error.message));
  });

  it('allows everything when billing is off', async () => {
    const off = new AllowAllEntitlements();
    await off.assertCanAddStore();
    await off.assertCanAddMember();
  });

  it('applies an active plan grant ahead of the subscription and the default plan, until it expires or is revoked', async () => {
    const w = world();
    w.stores = 3;
    await assert.rejects(entitlements(w).assertCanAddStore(TENANT), PlanLimitError, 'Free allows 1 store');

    w.grant = grantFixture('scale', { expiresAt: d('2026-08-01T00:00:00Z') });
    await entitlements(w).assertCanAddStore(TENANT);

    w.now = d('2026-08-01T00:00:00Z');
    await assert.rejects(entitlements(w).assertCanAddStore(TENANT), PlanLimitError, 'expired: back to the default plan');

    w.now = d('2026-07-20T12:00:00Z');
    w.grant = { ...w.grant, revokedAt: d('2026-07-10T00:00:00Z'), revokedBy: 'user_admin' };
    await assert.rejects(entitlements(w).assertCanAddStore(TENANT), PlanLimitError, 'revoked');
  });

  it('lets the grant win even over a bigger paid plan (the admin decided)', async () => {
    const w = world();
    w.subscribeToPro();
    w.subscription!.planKey = 'scale';
    w.stores = 5;
    await entitlements(w).assertCanAddStore(TENANT);
    w.grant = grantFixture('pro');
    await assert.rejects(entitlements(w).assertCanAddStore(TENANT), (error: unknown) => error instanceof PlanLimitError && /Pro plan allows 5 stores/.test(error.message));
  });
});

describe('checkout', () => {
  const urls = { success: 'https://app/ok', cancel: 'https://app/no', return: 'https://app/billing' };
  const tenants = { findName: async () => 'Loja Foz' };
  const start = (w: World) => new StartCheckout(w.gateway, runner, w.subscriptions, tenants, w.catalog, urls, { newId: () => 's-new', now: () => w.now });

  it('creates the Stripe customer once and reuses it', async () => {
    const w = new World();
    const input = { planKey: 'pro', billingEmail: 'dono@example.com' };
    assert.deepEqual(await start(w).execute(TENANT, input), { url: 'https://checkout.stripe.test/session' });
    await start(w).execute(TENANT, input);

    assert.equal(w.customersCreated, 1);
    assert.equal(w.checkouts.length, 2);
    assert.equal(w.checkouts[0]!.customerId, 'cus_new_1');
    assert.equal(w.checkouts[0]!.priceId, 'price_pro');
    assert.equal(w.checkouts[0]!.successUrl, urls.success);
  });

  it('only offers the trial to a tenant that never had a subscription, with the length set on the plan', async () => {
    const w = new World();
    w.planStore.repository.plans.find((plan) => plan.key === 'pro')!.trialDays = 14;
    w.catalog.invalidate();
    await start(w).execute(TENANT, { planKey: 'pro', billingEmail: null });
    assert.equal(w.checkouts[0]!.trialDays, 14);

    await start(w).execute(TENANT, { planKey: 'scale', billingEmail: null });
    assert.equal(w.checkouts[1]!.trialDays, null, 'scale has no trial');

    w.subscribeToPro({ status: 'canceled' });
    w.subscription!.status = 'canceled';
    await start(w).execute(TENANT, { planKey: 'pro', billingEmail: null });
    assert.equal(w.checkouts[2]!.trialDays, null);
  });

  it('sells the current price of the plan, never a retired one', async () => {
    const w = new World();
    await w.planStore.repository.addPrice(w.planStore.repository.plans.find((plan) => plan.key === 'pro')!.id, priceFixture('price_pro_v2', 24_900));
    w.catalog.invalidate();
    await start(w).execute(TENANT, { planKey: 'pro', billingEmail: null });
    assert.equal(w.checkouts[0]!.priceId, 'price_pro_v2');
  });

  it('refuses archived plans, the default plan and a tenant that already subscribes', async () => {
    const w = new World();
    await assert.rejects(start(w).execute(TENANT, { planKey: 'free', billingEmail: null }), /default plan is not sold/);
    await assert.rejects(start(w).execute(TENANT, { planKey: 'nope', billingEmail: null }), ValidationError);
    await assert.rejects(start(w).execute(TENANT, { planKey: 42, billingEmail: null }), ValidationError);

    w.planStore.repository.plans.find((plan) => plan.key === 'scale')!.status = 'archived';
    w.catalog.invalidate();
    await assert.rejects(start(w).execute(TENANT, { planKey: 'scale', billingEmail: null }), /not available for new subscriptions/);

    w.subscribeToPro();
    await assert.rejects(start(w).execute(TENANT, { planKey: 'pro', billingEmail: null }), BusinessRuleError);
    assert.equal(w.checkouts.length, 0);
  });

  it('is unavailable when billing is not enabled', async () => {
    const w = new World();
    const disabled = new StartCheckout(null, runner, w.subscriptions, tenants, w.catalog, urls);
    await assert.rejects(disabled.execute(TENANT, { planKey: 'pro', billingEmail: null }), BusinessRuleError);
  });
});

describe('billing overview', () => {
  it('shows the plan, the usage and the fee accumulated since the last renewal', async () => {
    const w = new World();
    w.subscribeToPro();
    w.stores = 2;
    w.members = 3;
    w.pendingInvitations = 1;
    w.paidOrders = [
      { paidAt: d('2026-05-20T10:00:00Z'), totalCents: 1_000_000 },
      { paidAt: d('2026-07-10T10:00:00Z'), totalCents: 400_000 },
    ];
    w.ledger.push({
      id: 'l1', tenantId: TENANT, stripeInvoiceId: 'in_june', kind: 'renewal', periodStart: d('2026-05-15T12:00:00Z'), periodEnd: d('2026-06-15T12:00:00Z'),
      revenueCents: 1_000_000, feeBps: 100, feeCents: 10_000, currency: 'brl', status: 'paid', stripeInvoiceItemId: 'ii_1', createdAt: d('2026-06-15T12:00:00Z'), updatedAt: d('2026-06-15T12:00:00Z'),
    });

    const overview = await new GetBillingOverview(true, runner, w.subscriptions, w.fees, w.revenue, w.usage, w.catalog, w.grants, { newId: () => 'x', now: () => w.now }).execute(TENANT);

    assert.equal(overview.currentPlan.key, 'pro');
    assert.deepEqual(overview.usage, { stores: 2, members: 4, channels: 0, agents: 0, aiReplies: 0 });
    assert.deepEqual([overview.monthlyPeriod.start.toISOString(), overview.monthlyPeriod.end.toISOString()], ['2026-07-01T03:00:00.000Z', '2026-08-01T03:00:00.000Z']);
    assert.equal(overview.upcomingFee?.periodStart.toISOString(), '2026-06-15T12:00:00.000Z');
    assert.equal(overview.upcomingFee?.revenueCents, 400_000);
    assert.equal(overview.upcomingFee?.estimatedFeeCents, 4_000);
    assert.equal(JSON.stringify(overview).includes('price_pro'), false, 'Stripe ids are not exposed');
  });

  it('shows a granted plan with its source and expiry, while the fee estimate keeps the subscription plan\'s rate', async () => {
    const w = new World();
    w.subscribeToPro();
    w.paidOrders = [{ paidAt: d('2026-07-10T10:00:00Z'), totalCents: 400_000 }];
    w.grant = grantFixture('scale', { expiresAt: d('2026-12-31T23:59:59-03:00') });

    const overview = await new GetBillingOverview(true, runner, w.subscriptions, w.fees, w.revenue, w.usage, w.catalog, w.grants, { newId: () => 'x', now: () => w.now }).execute(TENANT);

    assert.equal(overview.currentPlan.key, 'scale');
    assert.equal(overview.planSource, 'grant');
    assert.deepEqual(overview.grant, { planKey: 'scale', startsAt: d('2026-07-01T00:00:00Z'), expiresAt: d('2027-01-01T02:59:59Z') });
    assert.equal(overview.upcomingFee?.feeBps, 100, 'Pro\'s 1%: the Stripe subscription is untouched');
    assert.equal(JSON.stringify(overview).includes('Parceria'), false, 'the reason stays with the platform');

    w.grant = null;
    const back = await new GetBillingOverview(true, runner, w.subscriptions, w.fees, w.revenue, w.usage, w.catalog, w.grants, { newId: () => 'x', now: () => w.now }).execute(TENANT);
    assert.deepEqual([back.currentPlan.key, back.planSource, back.grant], ['pro', 'subscription', null]);
  });

  it('reports billing as disabled with the default plan', async () => {
    const w = new World();
    const overview = await new GetBillingOverview(false, runner, w.subscriptions, w.fees, w.revenue, w.usage, w.catalog, w.grants).execute(TENANT);
    assert.equal(overview.enabled, false);
    assert.equal(overview.currentPlan.key, 'default');
    assert.equal(overview.plans.length, 1);
    assert.equal(overview.upcomingFee, null);
  });

  it('lists the active plans in order, plus the tenant\'s own plan even when archived, at the price it subscribed to', async () => {
    const w = new World();
    w.subscribeToPro();
    const repository = w.planStore.repository;
    const pro = repository.plans.find((plan) => plan.key === 'pro')!;
    await repository.addPrice(pro.id, priceFixture('price_pro_v2', 24_900)); // grandfathered: the tenant stays on price_pro
    pro.status = 'archived';
    repository.plans.find((plan) => plan.key === 'scale')!.status = 'archived';
    w.catalog.invalidate();

    const overview = await new GetBillingOverview(true, runner, w.subscriptions, w.fees, w.revenue, w.usage, w.catalog, w.grants).execute(TENANT);

    assert.deepEqual(overview.plans.map((plan) => plan.key), ['free', 'pro'], 'archived scale is hidden, archived pro stays for its subscriber');
    assert.equal(overview.currentPlan.monthlyPriceCents, 19_900);
    assert.equal(overview.plans.find((plan) => plan.key === 'pro')!.monthlyPriceCents, 19_900);
    assert.equal(overview.plans.find((plan) => plan.key === 'pro')!.purchasable, false);
  });
});

describe('plans in the database', () => {
  const pro = (w: World) => w.planStore.repository.plans.find((plan) => plan.key === 'pro')!;

  it('keeps a grandfathered subscriber on the plan through the retired price, and records the price they pay', async () => {
    const w = new World();
    w.subscribeToPro();
    await w.planStore.repository.addPrice(pro(w).id, priceFixture('price_pro_v2', 24_900));
    w.catalog.invalidate();

    await w.send(subscriptionEvent('customer.subscription.updated')); // the subscription is still on price_pro
    assert.equal(w.subscription!.planKey, 'pro');
    assert.equal(w.subscription!.stripePriceId, 'price_pro');
    assert.equal((await w.catalog.resolveByStripePriceId('price_pro'))!.key, 'pro');
    assert.equal(w.catalog.currentPriceOf(pro(w))!.stripePriceId, 'price_pro_v2');
  });

  it('reads the fee rate at invoice creation: an edit of feeBps applies to the next renewal, even from a stale cache', async () => {
    const w = new World();
    w.subscribeToPro();
    w.paidOrders = [{ paidAt: d('2026-06-10T10:00:00Z'), totalCents: 1_000_000 }];
    await w.catalog.list(); // warm the cache with 1%
    pro(w).feeBps = 250; // another instance edited the plan: this one has not invalidated yet

    await w.send(invoiceCreated('in_june', '2026-06-15T12:00:00Z'));

    assert.equal(w.ledger[0]!.feeBps, 250);
    assert.equal(w.invoiceItems[0]!.amountCents, 25_000);
  });

  it('resolves a price created on another instance by refreshing the cache once', async () => {
    const w = new World();
    w.subscribeToPro();
    await w.catalog.list();
    await w.planStore.repository.addPrice(pro(w).id, priceFixture('price_pro_v2', 24_900));
    w.stripe.get('sub_1')!.priceId = 'price_pro_v2';

    await w.send(subscriptionEvent('customer.subscription.updated'));

    assert.equal(w.subscription!.planKey, 'pro');
    assert.equal(w.subscription!.stripePriceId, 'price_pro_v2');
  });

  it('falls back to the default plan for a price no plan knows', async () => {
    const w = new World();
    w.subscribeToPro();
    w.stripe.get('sub_1')!.priceId = 'price_unknown';
    await w.send(subscriptionEvent('customer.subscription.updated'));
    assert.equal(w.subscription!.planKey, null);
    assert.equal(w.subscription!.stripePriceId, null);
  });

  it('lowering a limit below the current usage deletes nothing: it only blocks new additions', async () => {
    const w = new World();
    w.subscribeToPro();
    w.stores = 4;
    const entitlements = new PlanEntitlements(runner, w.subscriptions, w.usage, w.catalog, w.grants, () => w.now);
    await entitlements.assertCanAddStore(TENANT);

    pro(w).limits = limitsFixture({ stores: 2, members: 10 });
    w.catalog.invalidate();
    await assert.rejects(entitlements.assertCanAddStore(TENANT), (error: unknown) => error instanceof PlanLimitError && /Pro plan allows 2 stores/.test(error.message));
    assert.equal(w.stores, 4, 'the existing stores are untouched');
  });

  it('keeps serving subscribers of an archived plan with its fee and limits', async () => {
    const w = new World();
    w.subscribeToPro();
    pro(w).status = 'archived';
    w.catalog.invalidate();
    w.stores = 3;
    await new PlanEntitlements(runner, w.subscriptions, w.usage, w.catalog, w.grants, () => w.now).assertCanAddStore(TENANT);
    w.paidOrders = [{ paidAt: d('2026-06-10T10:00:00Z'), totalCents: 1_000_000 }];
    await w.send(invoiceCreated('in_june', '2026-06-15T12:00:00Z'));
    assert.equal(w.ledger[0]!.feeBps, 100);
  });
});
