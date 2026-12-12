import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { BuyerWhatsapp, BuyerWhatsappResult } from '../../../shared/application/buyer-whatsapp.port';
import type { EmailMessage, EmailSender } from '../../../shared/application/email-sender.port';
import type { TenantTransactionRunner } from '../../../shared/application/tenant-transaction-runner.port';
import { Order } from '../domain/order';
import { shipmentTrackingUrl } from '../domain/carriers';
import { NotifyBuyerOfShipment } from './notify-buyer-of-shipment';
import type { OrderRepository } from './ports';
import type { LedgerOutcome, NotificationLedger, ShipmentChange, ShipmentNotificationContext, ShipmentNotificationReader, ShipmentNotifier } from './shipment-notifications';
import { UpdateShipment } from './use-cases';

const TENANT = '3f2c1d0e-8a7b-4c6d-9e5f-0a1b2c3d4e5f';
const ORDER = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const SHIPMENT = '11111111-2222-4333-8444-555555555555';
const BUYER_EMAIL = 'maria.compradora@example.com';

const runner: TenantTransactionRunner = {
  run: (_tenantId, work) => work(),
  runAsUser: (_userId, work) => work(),
  runAsSystem: (work) => work(),
};

class FakeLedger implements NotificationLedger {
  entries = new Map<string, LedgerOutcome | 'pending'>();
  private key({ subjectId, event, kind = 'shipment_status' }: { subjectId: string; event: string; kind?: string }) {
    return kind === 'shipment_status' ? `${subjectId}:${event}` : `${kind}:${subjectId}:${event}`;
  }
  claim(entry: { tenantId: string; subjectId: string; event: string; kind?: string }) {
    const key = this.key(entry);
    if (this.entries.has(key)) return Promise.resolve(false);
    this.entries.set(key, 'pending');
    return Promise.resolve(true);
  }
  settle(entry: { subjectId: string; event: string; kind?: string }, outcome: LedgerOutcome) {
    this.entries.set(this.key(entry), outcome);
    return Promise.resolve();
  }
}

class FakeSender implements EmailSender {
  sent: EmailMessage[] = [];
  result: { success: boolean; provider: string; error?: string } = { success: true, provider: 'fake' };
  throwWith: Error | null = null;
  send(message: EmailMessage) {
    if (this.throwWith) return Promise.reject(this.throwWith);
    this.sent.push(message);
    return Promise.resolve(this.result);
  }
}

const context = (overrides: Partial<ShipmentNotificationContext> = {}): ShipmentNotificationContext => ({
  reference: '9A8B7C6D',
  buyerName: 'Maria <b>Silva</b>',
  buyerEmail: BUYER_EMAIL,
  storeName: 'Loja do Paraguai',
  storeContactEmail: 'contato@loja.com.br',
  storeUrl: null,
  storeId: '33333333-3333-4333-8333-333333333333',
  buyerPhone: null,
  notifyWhatsapp: false,
  notifyBuyers: true,
  isTest: false,
  ...overrides,
});

const change = (status: ShipmentChange['shipment']['status'], previousStatus: ShipmentChange['previousStatus'], extra: Partial<ShipmentChange['shipment']> = {}): ShipmentChange => {
  const shipment = {
    id: SHIPMENT,
    carrier: 'Correios',
    carrierCode: null,
    trackingCode: 'AB123456789BR',
    trackingUrl: null,
    status,
    estimatedDeliveryDate: '2026-03-09',
    contactName: null,
    contactPhone: null,
    notes: null,
    items: [],
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...extra,
  };
  return { tenantId: TENANT, orderId: ORDER, previousStatus, items: [{ description: 'Capinha <script>', quantity: 2 }], shipment: { ...shipment, trackingUrl: shipmentTrackingUrl(shipment) } };
};

function setup(ctx: ShipmentNotificationContext | null = context(), whatsappResult: BuyerWhatsappResult = 'sent') {
  const ledger = new FakeLedger();
  const sender = new FakeSender();
  const logs: string[] = [];
  const whatsappSent: { tenantId: string; storeId: string; phone: string; text: string }[] = [];
  const whatsapp: BuyerWhatsapp = {
    send: (message) => {
      whatsappSent.push(message);
      return Promise.resolve(whatsappResult);
    },
  };
  const reader: ShipmentNotificationReader = { find: () => Promise.resolve(ctx) };
  const notifier = new NotifyBuyerOfShipment(runner, reader, ledger, sender, (message) => logs.push(message), whatsapp);
  return { ledger, sender, logs, notifier, whatsappSent };
}

describe('NotifyBuyerOfShipment: WhatsApp', () => {
  const on = (overrides: Partial<ShipmentNotificationContext> = {}) => context({ notifyWhatsapp: true, buyerPhone: '(45) 99999-0000', ...overrides });

  it('sends one message per shipment and event through the store\'s channel, apart from the e-mail', async () => {
    const { notifier, whatsappSent, sender, ledger } = setup(on());
    await notifier.processWhatsapp(change('posted', 'pending'));
    await notifier.processWhatsapp(change('posted', 'pending'));
    assert.equal(whatsappSent.length, 1, 'once per (shipment, event)');
    assert.deepEqual([whatsappSent[0]!.tenantId, whatsappSent[0]!.storeId, whatsappSent[0]!.phone], [TENANT, '33333333-3333-4333-8333-333333333333', '5545999990000']);
    assert.match(whatsappSent[0]!.text, /Seu pedido \*9A8B7C6D\* na Loja do Paraguai foi enviado/);
    assert.equal(ledger.entries.get(`shipment_status_whatsapp:${SHIPMENT}:shipped`), 'sent');
    assert.equal(sender.sent.length, 0, 'the e-mail is a separate path');
    await notifier.process(change('posted', 'pending'));
    assert.equal(sender.sent.length, 1, 'the e-mail still goes out after the WhatsApp claim');
  });

  it('does nothing, and leaves no trace, when the store has it off', async () => {
    const { notifier, whatsappSent, ledger } = setup(on({ notifyWhatsapp: false }));
    await notifier.processWhatsapp(change('posted', 'pending'));
    assert.equal(whatsappSent.length, 0);
    assert.equal(ledger.entries.size, 0);
  });

  it('records a buyer without a usable phone, and a store without a connected channel, as skipped', async () => {
    const noPhone = setup(on({ buyerPhone: '123' }));
    await noPhone.notifier.processWhatsapp(change('delivered', 'posted'));
    assert.equal(noPhone.whatsappSent.length, 0);
    assert.equal(noPhone.ledger.entries.get(`shipment_status_whatsapp:${SHIPMENT}:delivered`), 'skipped_no_phone');

    const noChannel = setup(on(), 'no_channel');
    await noChannel.notifier.processWhatsapp(change('posted', 'pending'));
    assert.equal(noChannel.ledger.entries.get(`shipment_status_whatsapp:${SHIPMENT}:shipped`), 'skipped_no_channel');

    const failed = setup(on(), 'failed');
    await failed.notifier.processWhatsapp(change('posted', 'pending'));
    assert.equal(failed.ledger.entries.get(`shipment_status_whatsapp:${SHIPMENT}:shipped`), 'failed');
  });
});

describe('NotifyBuyerOfShipment', () => {
  it('marks the e-mail of a test order with [TESTE] and a first line saying so, and leaves live orders alone', async () => {
    const test = setup(context({ isTest: true }));
    await test.notifier.process(change('posted', 'pending'));
    const email = test.sender.sent[0]!;
    assert.match(email.subject, /^\[TESTE\] Seu pedido 9A8B7C6D foi enviado/);
    assert.match(email.text.split('\n')[0]!, /^Este é um pedido de TESTE/);
    assert.match(email.html, /pedido de TESTE/);
    assert.equal(email.to, BUYER_EMAIL, 'test e-mails are still delivered: tenants need to see them');

    const live = setup();
    await live.notifier.process(change('posted', 'pending'));
    assert.ok(!live.sender.sent[0]!.subject.includes('TESTE') && !live.sender.sent[0]!.text.includes('TESTE'));
  });

  it('e-mails the buyer when a shipment is posted: store identity, tracking details and a Correios link', async () => {
    const { notifier, sender, ledger } = setup();
    await notifier.process(change('posted', 'pending'));

    assert.equal(sender.sent.length, 1);
    const email = sender.sent[0]!;
    assert.equal(email.to, BUYER_EMAIL);
    assert.equal(email.fromName, 'Loja do Paraguai');
    assert.equal(email.replyTo, 'contato@loja.com.br');
    assert.match(email.subject, /Seu pedido 9A8B7C6D foi enviado - Loja do Paraguai/);
    for (const part of [email.html, email.text]) {
      assert.match(part, /AB123456789BR/);
      assert.match(part, /Correios/);
      assert.match(part, /09\/03\/2026/);
      assert.match(part, /rastreamento\.correios\.com\.br\/app\/index\.php\?objetos=AB123456789BR/);
    }
    assert.ok(!email.html.includes('<script>') && !email.html.includes('<b>Silva'), 'dynamic text is HTML-escaped');
    assert.match(email.html, /Capinha &lt;script&gt;/);
    assert.equal(ledger.entries.get(`${SHIPMENT}:shipped`), 'sent');
  });

  it('sends one e-mail per (shipment, event): a retry, a second instance, or posted -> in_transit do not repeat it', async () => {
    const { notifier, sender } = setup();
    await notifier.process(change('posted', 'pending'));
    await notifier.process(change('posted', 'pending'));
    await Promise.all([notifier.process(change('posted', 'pending')), notifier.process(change('in_transit', 'posted'))]);
    assert.equal(sender.sent.length, 1);
    await notifier.process(change('delivered', 'in_transit'));
    assert.equal(sender.sent.length, 2);
    assert.match(sender.sent[1]!.subject, /entregue/);
  });

  it('tells the buyer about a delivery problem, and stays silent for pending and cancelled shipments', async () => {
    const { notifier, sender } = setup();
    await notifier.process(change('failed', 'in_transit'));
    assert.match(sender.sent[0]!.subject, /Problema na entrega/);
    await notifier.process(change('cancelled', 'pending'));
    await notifier.process(change('pending', 'cancelled'));
    assert.equal(sender.sent.length, 1);
  });

  it('respects the store opt-out and records the skip, without sending', async () => {
    const { notifier, sender, ledger } = setup(context({ notifyBuyers: false }));
    await notifier.process(change('posted', 'pending'));
    assert.equal(sender.sent.length, 0);
    assert.equal(ledger.entries.get(`${SHIPMENT}:shipped`), 'skipped_opt_out');
  });

  it('records orders without a buyer e-mail as skipped', async () => {
    const { notifier, sender, ledger } = setup(context({ buyerEmail: null }));
    await notifier.process(change('delivered', 'in_transit'));
    assert.equal(sender.sent.length, 0);
    assert.equal(ledger.entries.get(`${SHIPMENT}:delivered`), 'skipped_no_email');
  });

  it('does nothing when the order cannot be read', async () => {
    const { notifier, sender, ledger } = setup(null);
    await notifier.process(change('posted', 'pending'));
    assert.equal(sender.sent.length, 0);
    assert.equal(ledger.entries.size, 0);
  });

  it('never throws: delivery failures are recorded and logged without the buyer\'s address', async () => {
    const refused = setup();
    refused.sender.result = { success: false, provider: 'none', error: `550 mailbox ${BUYER_EMAIL} unavailable` };
    refused.notifier.shipmentStatusChanged(change('posted', 'pending'));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(refused.ledger.entries.get(`${SHIPMENT}:shipped`), 'failed');
    assert.equal(refused.logs.length, 1);
    assert.ok(!refused.logs[0]!.includes(BUYER_EMAIL) && !refused.logs[0]!.includes('maria'), refused.logs[0]);

    const crashed = setup();
    crashed.sender.throwWith = new Error(`smtp exploded for ${BUYER_EMAIL}`);
    crashed.notifier.shipmentStatusChanged(change('posted', 'pending'));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(crashed.ledger.entries.get(`${SHIPMENT}:shipped`), 'failed');
    assert.ok(crashed.logs.every((line) => !line.includes(BUYER_EMAIL)));

    const broken = setup();
    const failingReader: ShipmentNotificationReader = { find: () => Promise.reject(new Error(`db error for ${BUYER_EMAIL}`)) };
    const logs: string[] = [];
    new NotifyBuyerOfShipment(runner, failingReader, broken.ledger, broken.sender, (message) => logs.push(message)).shipmentStatusChanged(change('posted', 'pending'));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(logs.length, 2, 'the e-mail path and the WhatsApp path each report the failure');
    assert.ok(logs.every((line) => !line.includes(BUYER_EMAIL)));
  });

  it('ignores changes that did not change the status', async () => {
    const { notifier, sender, ledger } = setup();
    notifier.shipmentStatusChanged(change('posted', 'posted'));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(sender.sent.length, 0);
    assert.equal(ledger.entries.size, 0);
  });

  it('links the carrier page when it is known (Correios, Jadlog...), and shows the code alone for free-text carriers', async () => {
    const { notifier, sender } = setup();
    await notifier.process(change('posted', 'pending', { carrier: 'Transportadora do Zé', trackingCode: 'JD0000123' }));
    assert.match(sender.sent[0]!.text, /JD0000123/);
    assert.ok(!sender.sent[0]!.text.includes('Rastrear') && !sender.sent[0]!.html.includes('Rastrear encomenda'));
    const jadlog = setup();
    await jadlog.notifier.process(change('posted', 'pending', { carrier: 'Jadlog', carrierCode: 'jadlog', trackingCode: '10000000000000' }));
    assert.match(jadlog.sender.sent[0]!.text, /jadlog\.com\.br\/jadlog\/tracking\?cte=10000000000000/);
  });
});

describe('UpdateShipment notifies after the change is saved', () => {
  function makeOrder() {
    const order = Order.create(
      { id: ORDER, tenantId: TENANT, storeId: SHIPMENT, customerId: SHIPMENT, items: [{ productId: null, description: 'Fone', quantity: 2, unitPriceCents: 1000 }] },
      (() => {
        let n = 0;
        return () => `00000000-0000-4000-8000-00000000000${++n}`;
      })(),
      new Date(0),
    );
    const item = order.toSnapshot().items[0]!;
    order.markPaid(new Date(0));
    order.addShipment({ id: SHIPMENT, allocations: [{ orderItemId: item.id, quantity: 2 }], carrier: 'Correios', trackingCode: 'AB123456789BR' }, new Date(0));
    return order;
  }

  function repoOf(order: Order): OrderRepository {
    return { findById: () => Promise.resolve(order), save: () => Promise.resolve() } as unknown as OrderRepository;
  }

  it('hands the notifier the new shipment, its previous status and the item descriptions', async () => {
    const seen: ShipmentChange[] = [];
    const notifier: ShipmentNotifier = { shipmentStatusChanged: (c) => void seen.push(c) };
    const useCase = new UpdateShipment(runner, repoOf(makeOrder()), undefined, notifier);

    const shipment = await useCase.execute(TENANT, ORDER, SHIPMENT, { status: 'posted' });
    assert.equal(shipment.status, 'posted');
    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.previousStatus, 'pending');
    assert.equal(seen[0]!.shipment.status, 'posted');
    assert.deepEqual(seen[0]!.items, [{ description: 'Fone', quantity: 2 }]);
  });

  it('a notifier that blows up cannot fail an update that is already saved', async () => {
    const notifier: ShipmentNotifier = {
      shipmentStatusChanged: () => {
        throw new Error('notifier bug');
      },
    };
    const useCase = new UpdateShipment(runner, repoOf(makeOrder()), undefined, notifier);
    assert.equal((await useCase.execute(TENANT, ORDER, SHIPMENT, { status: 'posted' })).status, 'posted');
  });

  it('reports every accepted update (the notifier decides what matters) and nothing for a rejected one', async () => {
    const seen: ShipmentChange[] = [];
    const notifier: ShipmentNotifier = { shipmentStatusChanged: (c) => void seen.push(c) };
    const useCase = new UpdateShipment(runner, repoOf(makeOrder()), undefined, notifier);
    await useCase.execute(TENANT, ORDER, SHIPMENT, { trackingCode: 'AB123456780BR' });
    assert.equal(seen.length, 1, 'the use case reports every update; the notifier decides (see "ignores changes that did not change the status")');
    assert.equal(seen[0]!.previousStatus, seen[0]!.shipment.status);
    await assert.rejects(useCase.execute(TENANT, ORDER, SHIPMENT, { status: 'delivered' }), /cannot move shipment/);
    assert.equal(seen.length, 1, 'a rejected change tells the buyer nothing');
  });
});
