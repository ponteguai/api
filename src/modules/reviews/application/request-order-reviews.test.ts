import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { BuyerWhatsapp } from '../../../shared/application/buyer-whatsapp.port';
import type { EmailMessage, EmailSender } from '../../../shared/application/email-sender.port';
import type { LedgerKind, LedgerOutcome, NotificationLedger } from '../../orders/application/shipment-notifications';
import { orderIdFromReviewCode } from '../domain/order-review';
import {
  REVIEW_MAX_AGE_MS,
  REVIEW_REMINDER_AFTER_MS,
  REVIEW_REMINDER_MIN_GAP_MS,
  REVIEW_REQUEST_AFTER_MS,
  RequestOrderReviews,
  dueReviewEvent,
  type ReviewRequestContext,
  type ReviewRequestReader,
} from './request-order-reviews';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const KEY = Buffer.alloc(32, 9);
const TENANT = '00000000-0000-4000-8000-000000000001';
const ORDER = '3f2a9c10-1d2b-4c3d-8e9f-0a1b2c3d4e5f';
const NOW = new Date('2026-12-20T12:00:00Z');

describe('dueReviewEvent', () => {
  const at = (hoursAgo: number) => new Date(NOW.getTime() - hoursAgo * HOUR);

  it('waits a day after the delivery, then asks once, and stops after two weeks', () => {
    assert.equal(dueReviewEvent(REVIEW_REQUEST_AFTER_MS - 1, {}, NOW.getTime()), null);
    assert.equal(dueReviewEvent(REVIEW_REQUEST_AFTER_MS, {}, NOW.getTime()), 'review_request');
    assert.equal(dueReviewEvent(2 * DAY, { review_request: { outcome: 'sent', at: at(24) } }, NOW.getTime()), null);
    assert.equal(dueReviewEvent(REVIEW_MAX_AGE_MS + 1, {}, NOW.getTime()), null);
  });

  it('never sends two messages in a row: a late first request is a request, not a reminder', () => {
    assert.equal(dueReviewEvent(REVIEW_REMINDER_AFTER_MS + DAY, {}, NOW.getTime()), 'review_request');
  });

  it('reminds once, four days after the delivery and two days after the request, when the request was delivered', () => {
    const sent = (hoursAgo: number) => ({ review_request: { outcome: 'sent', at: at(hoursAgo) } });
    assert.equal(dueReviewEvent(REVIEW_REMINDER_AFTER_MS, sent(REVIEW_REMINDER_MIN_GAP_MS / HOUR), NOW.getTime()), 'review_reminder');
    assert.equal(dueReviewEvent(REVIEW_REMINDER_AFTER_MS, sent(REVIEW_REMINDER_MIN_GAP_MS / HOUR - 1), NOW.getTime()), null, 'too soon after the request');
    assert.equal(dueReviewEvent(REVIEW_REMINDER_AFTER_MS, { review_request: { outcome: 'skipped_no_phone', at: at(60) } }, NOW.getTime()), null, 'the request never reached the buyer');
    assert.equal(dueReviewEvent(REVIEW_REMINDER_AFTER_MS, { ...sent(60), review_reminder: { outcome: 'sent', at: at(1) } }, NOW.getTime()), null, 'one reminder only');
  });
});

type Recorded = ReviewRequestContext['recorded'];

function setup(overrides: Partial<ReviewRequestContext> = {}, deliveredHoursAgo = 30) {
  const context: ReviewRequestContext = {
    storeId: '00000000-0000-4000-8000-0000000000aa',
    storeName: 'Casa del Raro',
    storeContactEmail: 'contato@loja.example',
    storeBaseUrl: 'https://casadelraro.com.br',
    reference: '3F2A9C10',
    buyerName: 'Maria Souza',
    buyerEmail: 'maria@example.com',
    buyerPhone: '+55 45 99999-0000',
    buyerErased: false,
    isTest: false,
    orderStatus: 'in_fulfillment',
    reviewed: false,
    emailOn: true,
    whatsappOn: true,
    recorded: { email: {}, whatsapp: {} },
    ...overrides,
  };
  const ledgerRows = new Map<string, string>();
  const key = (entry: { subjectId: string; event: string; kind?: LedgerKind }) => `${entry.kind}|${entry.subjectId}|${entry.event}`;
  const ledger: NotificationLedger = {
    claim: (entry) => {
      if (ledgerRows.has(key(entry))) return Promise.resolve(false);
      ledgerRows.set(key(entry), 'pending');
      return Promise.resolve(true);
    },
    settle: (entry, outcome: LedgerOutcome) => {
      ledgerRows.set(key(entry), outcome);
      return Promise.resolve();
    },
  };
  const reader: ReviewRequestReader = {
    findCandidates: () => Promise.resolve([{ tenantId: TENANT, orderId: ORDER, deliveredAt: new Date(NOW.getTime() - deliveredHoursAgo * HOUR) }]),
    find: () => Promise.resolve(context),
  };
  const emails: EmailMessage[] = [];
  const sender: EmailSender = { send: (message) => (emails.push(message), Promise.resolve({ success: true, provider: 'test' })) };
  const whatsapps: { phone: string; text: string }[] = [];
  const whatsapp: BuyerWhatsapp = { send: ({ phone, text }) => (whatsapps.push({ phone, text }), Promise.resolve('sent')) };
  const runner = {
    run: <T>(_t: string, work: () => Promise<T>) => work(),
    runAsUser: <T>(_u: string, work: () => Promise<T>) => work(),
    runAsSystem: <T>(work: () => Promise<T>) => work(),
  };
  const logs: string[] = [];
  const job = (channels: { sender?: EmailSender | null } = {}) =>
    new RequestOrderReviews(runner, reader, ledger, channels.sender === undefined ? sender : channels.sender, whatsapp, KEY, (message) => logs.push(message), () => NOW);
  return { context, job, ledgerRows, emails, whatsapps, logs };
}

describe('RequestOrderReviews', () => {
  it('sends the request by e-mail and WhatsApp with a signed link to the store, and records both once', async () => {
    const { job, emails, whatsapps, ledgerRows } = setup();
    assert.deepEqual(await job().runOnce(), { scanned: 1, sent: 2, failed: 0, skipped: 0 });
    assert.equal(emails.length, 1);
    assert.equal(emails[0]!.to, 'maria@example.com');
    assert.equal(emails[0]!.fromName, 'Casa del Raro');
    assert.equal(emails[0]!.replyTo, 'contato@loja.example');
    const link = /https:\/\/casadelraro\.com\.br\/avaliar\/(\S+)/.exec(emails[0]!.text)?.[1];
    assert.ok(link, 'the e-mail carries the review link');
    assert.equal(orderIdFromReviewCode(link, KEY), ORDER, 'the code is signed and names the order');
    assert.match(whatsapps[0]!.text, /https:\/\/casadelraro\.com\.br\/avaliar\//);
    assert.deepEqual([...ledgerRows.values()], ['sent', 'sent']);

    // A second run (or another replica) finds both already claimed: nothing is sent twice
    assert.deepEqual(await job().runOnce(), { scanned: 1, sent: 0, failed: 0, skipped: 0 });
    assert.equal(emails.length + whatsapps.length, 2);
  });

  it('only uses the channels the store switched on', async () => {
    const { job, emails, whatsapps, ledgerRows } = setup({ whatsappOn: false });
    await job().runOnce();
    assert.deepEqual([emails.length, whatsapps.length], [1, 0]);
    assert.equal(ledgerRows.size, 1, 'a channel that is off leaves no trace');
  });

  it('records what it could not do instead of retrying: no phone, no e-mail, no address for the store', async () => {
    const noContact = setup({ buyerEmail: null, buyerPhone: null });
    assert.deepEqual(await noContact.job().runOnce(), { scanned: 1, sent: 0, failed: 0, skipped: 2 });
    assert.deepEqual([...noContact.ledgerRows.values()].sort(), ['skipped_no_email', 'skipped_no_phone']);

    const noLink = setup({ storeBaseUrl: null });
    assert.deepEqual(await noLink.job().runOnce(), { scanned: 1, sent: 0, failed: 0, skipped: 2 });
    assert.deepEqual([...noLink.ledgerRows.values()], ['skipped_no_link', 'skipped_no_link']);
  });

  it('asks nobody about a test order, an erased buyer, a cancelled order or an order that was already rated', async () => {
    for (const change of [{ isTest: true }, { buyerErased: true }, { orderStatus: 'cancelled' }, { reviewed: true }]) {
      const { job, emails, whatsapps, ledgerRows } = setup(change);
      assert.deepEqual(await job().runOnce(), { scanned: 1, sent: 0, failed: 0, skipped: 0 }, JSON.stringify(change));
      assert.equal(emails.length + whatsapps.length + ledgerRows.size, 0);
    }
  });

  it('sends the reminder text when the first message was sent days ago', async () => {
    const recorded: Recorded = { email: { review_request: { outcome: 'sent', at: new Date(NOW.getTime() - 3 * DAY) } }, whatsapp: { review_request: { outcome: 'sent', at: new Date(NOW.getTime() - 3 * DAY) } } };
    const { job, emails, whatsapps } = setup({ recorded }, 5 * 24);
    assert.equal((await job().runOnce()).sent, 2);
    assert.match(emails[0]!.subject, /Lembrete/);
    assert.match(whatsapps[0]!.text, /Ainda dá tempo/);
  });

  it('works without an e-mail provider, and never throws when the list cannot be read', async () => {
    const { job, emails, whatsapps } = setup();
    await job({ sender: null }).runOnce();
    assert.deepEqual([emails.length, whatsapps.length], [0, 1]);

    const broken = new RequestOrderReviews(
      { run: (_t, work) => work(), runAsUser: (_u, work) => work(), runAsSystem: () => Promise.reject(new Error('db down')) },
      { findCandidates: () => Promise.reject(new Error('db down')), find: () => Promise.resolve(null) },
      { claim: () => Promise.resolve(true), settle: () => Promise.resolve() },
      null,
      { send: () => Promise.resolve('sent') },
      KEY,
    );
    assert.deepEqual(await broken.runOnce(), { scanned: 0, sent: 0, failed: 0, skipped: 0 });
  });
});
