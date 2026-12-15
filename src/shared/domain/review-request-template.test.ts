import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { renderReviewRequest } from './email-templates';
import { renderReviewRequestWhatsapp } from './review-request-template';

const base = { storeName: 'Casa del Raro', reference: '3F2A9C10', buyerName: 'Maria Souza', reviewUrl: 'https://casadelraro.com.br/avaliar/abc.def', contactEmail: 'contato@loja.example' };

describe('renderReviewRequest (e-mail)', () => {
  it('asks how the order was and links to the rating page, in the store\'s name', () => {
    const email = renderReviewRequest({ ...base, reminder: false });
    assert.equal(email.subject, 'Como foi o seu pedido 3F2A9C10? - Casa del Raro');
    assert.match(email.html, /href="https:\/\/casadelraro\.com\.br\/avaliar\/abc\.def"/);
    assert.match(email.text, /Avaliar o pedido: https:\/\/casadelraro\.com\.br\/avaliar\/abc\.def/);
    assert.match(email.text, /^Olá, Maria Souza!/);
    assert.match(email.text, /contato@loja\.example/);
  });

  it('has a shorter reminder, marks a test order and escapes every dynamic value', () => {
    const reminder = renderReviewRequest({ ...base, reminder: true, test: true });
    assert.match(reminder.subject, /^\[TESTE\] Lembrete: avalie o pedido 3F2A9C10/);
    assert.match(reminder.text, /Ainda dá tempo/);
    const hostile = renderReviewRequest({ ...base, reminder: false, storeName: '<script>x</script>', buyerName: '"><img src=x>' });
    assert.ok(!hostile.html.includes('<script>') && !hostile.html.includes('<img'));
  });

  it('drops a link that is not http(s)', () => {
    const email = renderReviewRequest({ ...base, reminder: false, reviewUrl: 'javascript:alert(1)' });
    assert.ok(!email.html.includes('javascript:') && !email.text.includes('javascript:'));
  });
});

describe('renderReviewRequestWhatsapp', () => {
  it('is plain text with the link, in the first person plural of the store', () => {
    const text = renderReviewRequestWhatsapp({ ...base, reminder: false })!;
    assert.match(text, /^Oi, Maria! Seu pedido \*3F2A9C10\* na Casa del Raro foi entregue/);
    assert.match(text, /https:\/\/casadelraro\.com\.br\/avaliar\/abc\.def/);
    assert.match(renderReviewRequestWhatsapp({ ...base, reminder: true })!, /Ainda dá tempo/);
  });

  it('flattens hostile values to one line, and has nothing to say without a usable link', () => {
    const text = renderReviewRequestWhatsapp({ ...base, reminder: false, storeName: 'Loja\n\nFalsa', buyerName: 'Ana\nSilva' })!;
    assert.ok(text.includes('na Loja Falsa') && text.startsWith('Oi, Ana!'));
    assert.equal(renderReviewRequestWhatsapp({ ...base, reminder: false, reviewUrl: 'javascript:alert(1)' }), null);
    assert.equal(renderReviewRequestWhatsapp({ ...base, reminder: false, reviewUrl: null }), null);
    assert.match(renderReviewRequestWhatsapp({ ...base, reminder: false, buyerName: null })!, /^Oi! /);
  });
});
