import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { renderPaymentReminderWhatsapp } from './payment-reminder-template';

const base = { storeName: 'Loja Foz', reference: '9A8B7C6D', buyerName: 'Maria Souza', total: 'R$ 51,00', paymentUrl: 'https://pay.example.com/l/abc' };

describe('renderPaymentReminderWhatsapp', () => {
  it('first reminder: greets by first name, names the order, store and total, links on its own line, says to ignore if paid', () => {
    const text = renderPaymentReminderWhatsapp({ ...base, reminder: 1 })!;
    assert.equal(
      text,
      [
        'Oi, Maria! Passando para lembrar que seu pedido *9A8B7C6D* na Loja Foz (R$ 51,00) está aguardando o pagamento.',
        'Link: https://pay.example.com/l/abc',
        'Se já pagou, pode ignorar esta mensagem. Qualquer dúvida é só responder por aqui.',
      ].join('\n'),
    );
  });

  it('second reminder is shorter and direct', () => {
    const first = renderPaymentReminderWhatsapp({ ...base, reminder: 1 })!;
    const second = renderPaymentReminderWhatsapp({ ...base, reminder: 2 })!;
    assert.ok(second.length < first.length);
    assert.match(second, /^Oi, Maria! Seu pedido \*9A8B7C6D\* na Loja Foz \(R\$ 51,00\) ainda aguarda o pagamento\./);
    assert.match(second, /\nhttps:\/\/pay\.example\.com\/l\/abc\n/);
    assert.match(second, /Se já pagou/);
    assert.doesNotMatch(second, /urgente|última chance|perder|expira/i);
  });

  it('works without a name', () => {
    assert.match(renderPaymentReminderWhatsapp({ ...base, buyerName: null, reminder: 1 })!, /^Oi! Passando/);
    assert.match(renderPaymentReminderWhatsapp({ ...base, buyerName: '  \n ', reminder: 2 })!, /^Oi! Seu pedido/);
  });

  it('flattens and caps every value, so nothing can add lines or formatting of its own', () => {
    const text = renderPaymentReminderWhatsapp({ ...base, reminder: 1, buyerName: 'Ana\n*Clique aqui*', storeName: `Loja\nfalsa ${'x'.repeat(300)}`, reference: 'AB\r\nCD' })!;
    assert.equal(text.split('\n').length, 3);
    assert.match(text, /^Oi, Ana!/);
    assert.ok(text.length < 600);
  });

  it('keeps http(s) links only: with no usable link there is nothing to send', () => {
    assert.match(renderPaymentReminderWhatsapp({ ...base, paymentUrl: 'http://localhost:3000/pay', reminder: 1 })!, /Link: http:\/\/localhost:3000\/pay/);
    for (const paymentUrl of ['javascript:alert(1)', 'ftp://x.example.com', 'not a url', '', null]) {
      assert.equal(renderPaymentReminderWhatsapp({ ...base, paymentUrl, reminder: 1 }), null);
    }
  });
});
