import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { BuyerWhatsapp, BuyerWhatsappResult } from '../../../shared/application/buyer-whatsapp.port';
import type { TenantTransactionRunner } from '../../../shared/application/tenant-transaction-runner.port';
import type { LedgerOutcome, NotificationLedger } from '../../orders/application/shipment-notifications';
import {
  PAYMENT_REMINDERS_PER_RUN,
  RemindUnpaidOrders,
  dueReminder,
  type PaymentReminderCandidate,
  type PaymentReminderContext,
} from './payment-reminders';

const HOUR = 60 * 60_000;
const NOW = new Date('2026-12-13T12:00:00.000Z');
const TENANT = '3f2c1d0e-8a7b-4c6d-9e5f-0a1b2c3d4e5f';
const STORE = '33333333-3333-4333-8333-333333333333';
const hoursAgo = (hours: number) => new Date(NOW.getTime() - hours * HOUR);
const orderId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const runner: TenantTransactionRunner = { run: (_t, work) => work(), runAsUser: (_u, work) => work(), runAsSystem: (work) => work() };

const context = (overrides: Partial<PaymentReminderContext> = {}): PaymentReminderContext => ({
  storeId: STORE,
  storeName: 'Loja Foz',
  reference: '9A8B7C6D',
  buyerName: 'Maria Souza',
  buyerPhone: '(45) 99999-0000',
  buyerErased: false,
  totalCents: 5100,
  isTest: false,
  orderStatus: 'pending_payment',
  notify: true,
  checkoutUrl: 'https://pay.example.com/l/abc',
  linkExpiresAt: new Date(NOW.getTime() + 5 * 24 * HOUR),
  recorded: {},
  ...overrides,
});

interface Order {
  ageHours: number;
  ctx?: Partial<PaymentReminderContext>;
}

function setup(orders: Order[], result: BuyerWhatsappResult = 'sent', perRun?: number) {
  const entries = new Map<string, LedgerOutcome | 'pending'>();
  const claimedAt = new Map<string, Date>();
  const ledger: NotificationLedger = {
    claim: ({ subjectId, event, kind = 'shipment_status' }) => {
      const key = `${kind}:${subjectId}:${event}`;
      if (entries.has(key)) return Promise.resolve(false);
      entries.set(key, 'pending');
      claimedAt.set(key, NOW);
      return Promise.resolve(true);
    },
    settle: ({ subjectId, event, kind = 'shipment_status' }, outcome) => {
      entries.set(`${kind}:${subjectId}:${event}`, outcome);
      return Promise.resolve();
    },
  };
  const messages: { tenantId: string; storeId: string; phone: string; text: string }[] = [];
  const whatsapp: BuyerWhatsapp = { send: (message) => (messages.push(message), Promise.resolve(result)) };
  const logs: string[] = [];
  const candidates: PaymentReminderCandidate[] = orders.map((order, index) => ({ tenantId: TENANT, orderId: orderId(index + 1), createdAt: hoursAgo(order.ageHours) }));
  const windows: { createdAfter: Date; createdBefore: Date }[] = [];
  const reader = {
    findCandidates: (window: { createdAfter: Date; createdBefore: Date; limit: number }) => (windows.push(window), Promise.resolve(candidates)),
    // What the database would know: the ledger entries of the order, with the order's own context
    find: (id: string) => {
      const index = candidates.findIndex((candidate) => candidate.orderId === id);
      const recorded: PaymentReminderContext['recorded'] = {};
      for (const event of ['reminder_1', 'reminder_2'] as const) {
        const outcome = entries.get(`payment_reminder_whatsapp:${id}:${event}`);
        if (outcome) recorded[event] = { outcome, at: claimedAt.get(`payment_reminder_whatsapp:${id}:${event}`)! };
      }
      return Promise.resolve(context({ ...orders[index]!.ctx, recorded: { ...recorded, ...orders[index]!.ctx?.recorded } }));
    },
  };
  const job = new RemindUnpaidOrders(runner, reader, ledger, whatsapp, (message) => logs.push(message), () => NOW, perRun);
  const outcomeOf = (n: number, event: 'reminder_1' | 'reminder_2') => entries.get(`payment_reminder_whatsapp:${orderId(n)}:${event}`);
  return { job, entries, messages, logs, windows, outcomeOf };
}

describe('dueReminder', () => {
  it('is due 2 hours after the order and again after 24 hours, never before, never after 72 hours', () => {
    const due = (hours: number, recorded = {}) => dueReminder(hours * HOUR, recorded, NOW.getTime());
    assert.equal(due(1.9), null);
    assert.equal(due(2), 'reminder_1');
    assert.equal(due(23.9), 'reminder_1');
    assert.equal(due(23.9, { reminder_1: { outcome: 'sent', at: hoursAgo(20) } }), null);
    assert.equal(due(24, { reminder_1: { outcome: 'sent', at: hoursAgo(22) } }), 'reminder_2');
    assert.equal(due(72), 'reminder_2');
    assert.equal(due(72.1), null);
  });

  it('sends only the latest due reminder: a day-old order that was never reminded gets the second one alone', () => {
    assert.equal(dueReminder(30 * HOUR, {}, NOW.getTime()), 'reminder_2');
    assert.equal(dueReminder(30 * HOUR, { reminder_2: { outcome: 'sent', at: hoursAgo(1) } }, NOW.getTime()), null);
  });

  it('keeps the second reminder away from a first one that is too recent, and drops it when the first found the link expired', () => {
    assert.equal(dueReminder(24 * HOUR, { reminder_1: { outcome: 'sent', at: hoursAgo(1) } }, NOW.getTime()), null);
    assert.equal(dueReminder(24 * HOUR, { reminder_1: { outcome: 'skipped_expired', at: hoursAgo(20) } }, NOW.getTime()), null);
    assert.equal(dueReminder(24 * HOUR, { reminder_1: { outcome: 'skipped_no_phone', at: hoursAgo(20) } }, NOW.getTime()), 'reminder_2');
  });
});

describe('RemindUnpaidOrders', () => {
  it('looks for unpaid orders between 2 and 72 hours old', async () => {
    const { job, windows } = setup([]);
    await job.runOnce();
    assert.deepEqual([windows[0]!.createdAfter, windows[0]!.createdBefore], [hoursAgo(72), hoursAgo(2)]);
  });

  it('sends nothing before the first reminder is due', async () => {
    const { job, messages, entries } = setup([{ ageHours: 1.5 }]);
    assert.deepEqual(await job.runOnce(), { scanned: 1, sent: 0, failed: 0, skipped: 0 });
    assert.equal(messages.length + entries.size, 0);
  });

  it('sends reminder 1 to the order\'s phone through the store\'s channel, with the link, once however often it runs', async () => {
    const { job, messages, outcomeOf } = setup([{ ageHours: 3 }]);
    assert.deepEqual(await job.runOnce(), { scanned: 1, sent: 1, failed: 0, skipped: 0 });
    await job.runOnce();
    await Promise.all([job.runOnce(), job.runOnce()]);
    assert.equal(messages.length, 1);
    assert.deepEqual([messages[0]!.tenantId, messages[0]!.storeId, messages[0]!.phone], [TENANT, STORE, '5545999990000']);
    assert.match(messages[0]!.text, /Maria/);
    assert.match(messages[0]!.text, /https:\/\/pay\.example\.com\/l\/abc/);
    assert.equal(outcomeOf(1, 'reminder_1'), 'sent');
  });

  it('sends reminder 2 (the shorter one) after 24 hours, once', async () => {
    const orders = [{ ageHours: 25, ctx: { recorded: { reminder_1: { outcome: 'sent', at: hoursAgo(22) } } } }];
    const { job, messages, outcomeOf } = setup(orders);
    await job.runOnce();
    await job.runOnce();
    assert.equal(messages.length, 1);
    assert.match(messages[0]!.text, /ainda aguarda o pagamento/);
    assert.equal(outcomeOf(1, 'reminder_2'), 'sent');
  });

  it('skips the second reminder when the first found the payment link expired', async () => {
    const { job, messages, entries } = setup([{ ageHours: 26, ctx: { recorded: { reminder_1: { outcome: 'skipped_expired', at: hoursAgo(24) } } } }]);
    await job.runOnce();
    assert.equal(messages.length + entries.size, 0);
  });

  it('records skipped_paid when the order is no longer pending once re-read, and never sends', async () => {
    const { job, messages, outcomeOf } = setup([{ ageHours: 3, ctx: { orderStatus: 'paid' } }]);
    assert.deepEqual(await job.runOnce(), { scanned: 1, sent: 0, failed: 0, skipped: 1 });
    assert.equal(messages.length, 0);
    assert.equal(outcomeOf(1, 'reminder_1'), 'skipped_paid');
  });

  it('records skipped_expired when the payment link is past its expiry', async () => {
    const { job, messages, outcomeOf } = setup([{ ageHours: 3, ctx: { linkExpiresAt: hoursAgo(1) } }]);
    await job.runOnce();
    await job.runOnce();
    assert.equal(messages.length, 0);
    assert.equal(outcomeOf(1, 'reminder_1'), 'skipped_expired');
  });

  it('records skipped_no_phone for a missing or unreadable phone, and never retries it', async () => {
    const { job, messages, outcomeOf } = setup([{ ageHours: 3, ctx: { buyerPhone: null } }, { ageHours: 3, ctx: { buyerPhone: 'abc' } }]);
    await job.runOnce();
    await job.runOnce();
    assert.equal(messages.length, 0);
    assert.deepEqual([outcomeOf(1, 'reminder_1'), outcomeOf(2, 'reminder_1')], ['skipped_no_phone', 'skipped_no_phone']);
  });

  it('records skipped_no_channel when the store has no connected channel, and failed when sending fails; neither is retried', async () => {
    const noChannel = setup([{ ageHours: 3 }], 'no_channel');
    await noChannel.job.runOnce();
    await noChannel.job.runOnce();
    assert.equal(noChannel.messages.length, 1);
    assert.equal(noChannel.outcomeOf(1, 'reminder_1'), 'skipped_no_channel');

    const failing = setup([{ ageHours: 3 }], 'failed');
    assert.deepEqual(await failing.job.runOnce(), { scanned: 1, sent: 0, failed: 1, skipped: 0 });
    await failing.job.runOnce();
    assert.equal(failing.messages.length, 1);
    assert.equal(failing.outcomeOf(1, 'reminder_1'), 'failed');
  });

  it('leaves no trace for stores that turned it off, test orders, erased customers and orders without a payment link', async () => {
    const { job, messages, entries } = setup([
      { ageHours: 3, ctx: { notify: false } },
      { ageHours: 3, ctx: { isTest: true } },
      { ageHours: 3, ctx: { buyerErased: true } },
      { ageHours: 3, ctx: { checkoutUrl: null } },
      { ageHours: 3, ctx: { checkoutUrl: 'javascript:alert(1)' } },
    ]);
    assert.deepEqual(await job.runOnce(), { scanned: 5, sent: 0, failed: 0, skipped: 0 });
    assert.equal(messages.length + entries.size, 0);
  });

  it('sends at most 20 reminders per run, the rest waits for the next run', async () => {
    const { job, messages } = setup(Array.from({ length: 45 }, () => ({ ageHours: 3 })));
    assert.equal(PAYMENT_REMINDERS_PER_RUN, 20);
    assert.equal((await job.runOnce()).sent, 20);
    assert.equal(messages.length, 20);
    assert.equal((await job.runOnce()).sent, 20);
    assert.equal((await job.runOnce()).sent, 5);
    assert.equal(messages.length, 45);
    assert.equal(new Set(messages.map((message) => message.text)).size, 1, 'same text for the same store and buyer data');
  });

  it('survives a failing order and a failing listing, logging only the error class', async () => {
    const entries = new Map<string, string>();
    const ledger: NotificationLedger = { claim: () => Promise.resolve(true), settle: () => Promise.resolve() };
    const logs: string[] = [];
    const sent: string[] = [];
    const reader = {
      findCandidates: () => Promise.resolve([1, 2].map((n) => ({ tenantId: TENANT, orderId: orderId(n), createdAt: hoursAgo(3) }))),
      find: (id: string) => (id === orderId(1) ? Promise.reject(new Error('maria@example.com is not reachable')) : Promise.resolve(context())),
    };
    const job = new RemindUnpaidOrders(runner, reader, ledger, { send: (m) => (sent.push(m.phone), Promise.resolve('sent' as const)) }, (message) => logs.push(message), () => NOW);
    assert.equal((await job.runOnce()).sent, 1);
    assert.deepEqual(logs, ['payment reminder failed: Error']);

    const broken = new RemindUnpaidOrders(runner, { findCandidates: () => Promise.reject(new Error('db down')), find: () => Promise.resolve(null) }, ledger, undefined, (message) => logs.push(message), () => NOW);
    assert.deepEqual(await broken.runOnce(), { scanned: 0, sent: 0, failed: 0, skipped: 0 });
    assert.equal(logs.length, 2);
    assert.equal(entries.size, 0);
  });
});
