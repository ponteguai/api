import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { BuyerWhatsapp, BuyerWhatsappResult } from '../../../shared/application/buyer-whatsapp.port';
import type { EmailMessage, EmailSender } from '../../../shared/application/email-sender.port';
import type { StaffAlerts } from '../../../shared/application/staff-alerts.port';
import type { CheckoutNotifier } from '../application/ports';
import { EmailCheckoutNotifier } from './email-checkout-notifier';

type Info = Parameters<CheckoutNotifier['orderPlaced']>[0];

const info = (overrides: Partial<Info> = {}): Info => ({
  tenantId: 't1',
  storeId: 's1',
  storeName: 'Loja Foz',
  storeContactEmail: null,
  storeUrl: null,
  notifyWhatsapp: true,
  reference: 'ABC12345',
  customer: { name: 'Maria', email: null, phone: '(45) 99999-0000' },
  items: [{ description: 'Cabo USB', quantity: 2, unitPriceCents: 2550 }],
  totalCents: 5100,
  checkoutUrl: 'https://pay.example/pl_1',
  onlinePayments: true,
  test: false,
  ...overrides,
});

function setup(result: BuyerWhatsappResult = 'sent') {
  const messages: { phone: string; text: string; storeId: string }[] = [];
  const emails: EmailMessage[] = [];
  const logs: string[] = [];
  const whatsapp: BuyerWhatsapp = { send: (message) => (messages.push(message), Promise.resolve(result)) };
  const sender: EmailSender = { send: (message) => (emails.push(message), Promise.resolve({ success: true, provider: 'fake' })) };
  const alerts: StaffAlerts = { notify: () => Promise.resolve() };
  return { notifier: new EmailCheckoutNotifier(sender, alerts, (message) => logs.push(message), whatsapp), messages, emails, logs };
}

describe('EmailCheckoutNotifier: WhatsApp', () => {
  it('sends the order summary and the payment link when the store has it on and the buyer left a phone', async () => {
    const { notifier, messages } = setup();
    await notifier.orderPlaced(info());
    assert.equal(messages.length, 1);
    assert.deepEqual([messages[0]!.phone, messages[0]!.storeId], ['5545999990000', 's1']);
    assert.ok(messages[0]!.text.includes('*ABC12345*') && messages[0]!.text.includes('Cabo USB') && messages[0]!.text.includes('https://pay.example/pl_1'));
  });

  it('works without an e-mail, and does not need a phone for the e-mail', async () => {
    const withEmail = setup();
    await withEmail.notifier.orderPlaced(info({ customer: { name: 'Maria', email: 'm@example.com', phone: null } }));
    assert.equal(withEmail.messages.length, 0);
    assert.equal(withEmail.emails.length, 1);
  });

  it('sends nothing when the store has it off or the phone is not usable', async () => {
    const off = setup();
    await off.notifier.orderPlaced(info({ notifyWhatsapp: false }));
    const bad = setup();
    await bad.notifier.orderPlaced(info({ customer: { name: 'Maria', email: null, phone: '123' } }));
    assert.equal(off.messages.length + bad.messages.length, 0);
  });

  it('logs a failed delivery without the number and never throws', async () => {
    const { notifier, logs } = setup('failed');
    await notifier.orderPlaced(info());
    assert.deepEqual(logs, ['order WhatsApp notification not delivered']);
  });
});
