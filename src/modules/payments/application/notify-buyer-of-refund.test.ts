import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { BuyerWhatsapp, BuyerWhatsappResult } from '../../../shared/application/buyer-whatsapp.port';
import type { EmailMessage, EmailSender } from '../../../shared/application/email-sender.port';
import type { TenantTransactionRunner } from '../../../shared/application/tenant-transaction-runner.port';
import type { LedgerOutcome, NotificationLedger } from '../../orders/application/shipment-notifications';
import type { Refund } from '../domain/refund';
import { NotifyBuyerOfRefund } from './notify-buyer-of-refund';
import type { RefundNotificationContext, RefundNotificationReader } from './ports';

const TENANT = '3f2c1d0e-8a7b-4c6d-9e5f-0a1b2c3d4e5f';
const STORE = '33333333-3333-4333-8333-333333333333';
const REFUND = '44444444-4444-4444-8444-444444444444';

const runner: TenantTransactionRunner = { run: (_t, work) => work(), runAsUser: (_u, work) => work(), runAsSystem: (work) => work() };

const context = (overrides: Partial<RefundNotificationContext> = {}): RefundNotificationContext => ({
  reference: '9A8B7C6D',
  buyerName: 'Maria',
  buyerEmail: 'maria@example.com',
  storeName: 'Loja Foz',
  storeContactEmail: null,
  storeUrl: null,
  notifyBuyers: true,
  totalCents: 5000,
  refundedCents: 5000,
  isTest: false,
  storeId: STORE,
  buyerPhone: '(45) 99999-0000',
  notifyWhatsapp: true,
  ...overrides,
});

function setup(ctx: RefundNotificationContext, result: BuyerWhatsappResult = 'sent') {
  const entries = new Map<string, LedgerOutcome | 'pending'>();
  const ledger: NotificationLedger = {
    claim: ({ subjectId, event, kind = 'shipment_status' }) => {
      const key = `${kind}:${subjectId}:${event}`;
      if (entries.has(key)) return Promise.resolve(false);
      entries.set(key, 'pending');
      return Promise.resolve(true);
    },
    settle: ({ subjectId, event, kind = 'shipment_status' }, outcome) => {
      entries.set(`${kind}:${subjectId}:${event}`, outcome);
      return Promise.resolve();
    },
  };
  const emails: EmailMessage[] = [];
  const sender: EmailSender = { send: (message) => (emails.push(message), Promise.resolve({ success: true, provider: 'fake' })) };
  const messages: { phone: string; text: string; storeId: string }[] = [];
  const whatsapp: BuyerWhatsapp = { send: (message) => (messages.push(message), Promise.resolve(result)) };
  const reader: RefundNotificationReader = { find: () => Promise.resolve(ctx) };
  return { notifier: new NotifyBuyerOfRefund(runner, reader, ledger, sender, () => undefined, whatsapp), entries, emails, messages };
}

const notice = (status: Refund['status'] = 'succeeded') => ({ tenantId: TENANT, orderId: 'o1', refund: { id: REFUND, status, amountCents: 2500 } as Refund });

describe('NotifyBuyerOfRefund: WhatsApp', () => {
  it('sends the refund once, with the amount, through the store\'s channel, apart from the e-mail', async () => {
    const { notifier, messages, entries, emails } = setup(context({ refundedCents: 2500 }));
    await notifier.processWhatsapp(notice());
    await notifier.processWhatsapp(notice());
    assert.equal(messages.length, 1);
    assert.deepEqual([messages[0]!.phone, messages[0]!.storeId], ['5545999990000', STORE]);
    assert.match(messages[0]!.text, /estorno parcial de R\$\s2\.500,00|estorno parcial de R\$ 25,00/);
    assert.equal(entries.get(`refund_whatsapp:${REFUND}:refund_succeeded`), 'sent');
    assert.equal(emails.length, 0);
  });

  it('says the whole amount when the order was refunded in full', async () => {
    const { notifier, messages } = setup(context());
    await notifier.processWhatsapp(notice());
    assert.match(messages[0]!.text, /valor total do seu pedido \*9A8B7C6D\*/);
  });

  it('ignores refunds that are not succeeded, stores with it off, and records no phone / no channel / failure', async () => {
    const pending = setup(context());
    await pending.notifier.processWhatsapp(notice('pending'));
    assert.equal(pending.messages.length + pending.entries.size, 0);

    const off = setup(context({ notifyWhatsapp: false }));
    await off.notifier.processWhatsapp(notice());
    assert.equal(off.messages.length + off.entries.size, 0);

    const noPhone = setup(context({ buyerPhone: null }));
    await noPhone.notifier.processWhatsapp(notice());
    assert.equal(noPhone.entries.get(`refund_whatsapp:${REFUND}:refund_succeeded`), 'skipped_no_phone');

    const noChannel = setup(context(), 'no_channel');
    await noChannel.notifier.processWhatsapp(notice());
    assert.equal(noChannel.entries.get(`refund_whatsapp:${REFUND}:refund_succeeded`), 'skipped_no_channel');

    const failed = setup(context(), 'failed');
    await failed.notifier.processWhatsapp(notice());
    assert.equal(failed.entries.get(`refund_whatsapp:${REFUND}:refund_succeeded`), 'failed');
  });
});
