import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ANNOUNCEMENT_FOOTER, escapeHtml, markdownLiteToHtml, renderAnnouncement, renderOrderConfirmation, renderRefundSucceeded, renderShipmentUpdate, renderStaffAlert, renderTeamInvitation, safeUrl, singleLine } from './email-templates';
import { formatBrl } from './money';

describe('helpers', () => {
  it('escapes HTML, restricts links to http(s) and keeps headers on one line', () => {
    assert.equal(escapeHtml(`<img src=x onerror="a('b')">&`), '&lt;img src=x onerror=&quot;a(&#39;b&#39;)&quot;&gt;&amp;');
    assert.equal(safeUrl('https://loja.example.com/pagar?x=1'), 'https://loja.example.com/pagar?x=1');
    for (const bad of ['javascript:alert(1)', 'data:text/html,hi', 'ftp://x.com', 'not a url', '', null, undefined]) assert.equal(safeUrl(bad), null);
    assert.equal(singleLine('Olá\r\nBcc: attacker@evil.com'), 'Olá Bcc: attacker@evil.com');
    assert.equal(singleLine('x'.repeat(500)).length, 150);
  });

  it('formats money in BRL', () => {
    assert.match(formatBrl(123456), /1\.234,56/);
  });
});

describe('renderTeamInvitation', () => {
  const base = { tenantName: 'Importadora Foz', inviterName: 'João', role: 'operator' as const, acceptUrl: 'https://app.example.com/invite?token=abc', expiresAt: new Date('2026-12-12T12:00:00Z') };

  it('contains who invited, the role in Portuguese, the link and the expiry', () => {
    const email = renderTeamInvitation(base);
    assert.equal(email.subject, 'Convite para Importadora Foz');
    for (const part of ['João', 'operador', 'Importadora Foz', 'https://app.example.com/invite?token=abc', '12/12/2026']) {
      assert.ok(email.html.includes(part) && email.text.includes(part), `missing ${part}`);
    }
  });

  it('is safe against hostile names and links', () => {
    const email = renderTeamInvitation({ ...base, tenantName: '<script>alert(1)</script>', inviterName: 'A"B\r\nBcc: x@y.z', acceptUrl: 'javascript:alert(1)' });
    assert.ok(!email.html.includes('<script>'));
    assert.ok(!/[\r\n]/.test(email.subject));
    assert.ok(!email.html.includes('javascript:') && !email.text.includes('javascript:'), 'unsafe links are dropped');
    assert.ok(!email.html.includes('Aceitar convite'), 'no button without a safe link');
  });
});

describe('renderOrderConfirmation', () => {
  const lines = [{ description: 'Cabo <USB>', quantity: 2, unitPrice: 'R$ 25,50', total: 'R$ 51,00' }];

  it('lists the items, the total and the payment link', () => {
    const email = renderOrderConfirmation({ storeName: 'Loja Foz', reference: 'ABC12345', lines, total: 'R$ 51,00', paymentUrl: 'https://checkout.pagar.me/pl_1' });
    assert.equal(email.subject, 'Pedido ABC12345 recebido - Loja Foz');
    assert.ok(email.html.includes('Cabo &lt;USB&gt;') && !email.html.includes('Cabo <USB>'));
    assert.ok(email.text.includes('2 x Cabo <USB> - R$ 51,00') && email.text.includes('https://checkout.pagar.me/pl_1'));
    assert.ok(email.html.includes('Pagar agora'));
  });

  it('explains what happens when there is no payment link yet', () => {
    const email = renderOrderConfirmation({ storeName: 'Loja', reference: 'X', lines, total: 'R$ 51,00', paymentUrl: null });
    assert.ok(email.text.includes('Entraremos em contato'));
    assert.ok(!email.html.includes('Pagar agora'));
  });

  it('links to the store\'s own frontend only when it has one (confirmation, shipment, refund)', () => {
    const shipment = { event: 'shipped' as const, storeName: 'Loja', reference: 'X', buyerName: null, items: [], carrier: null, trackingCode: null, trackingUrl: null, estimatedDelivery: null, contactEmail: null };
    const refund = { storeName: 'Loja', reference: 'X', buyerName: null, amount: 'R$ 1,00', full: true, contactEmail: null };
    const emails = (storeUrl: string | null) => [
      renderOrderConfirmation({ storeName: 'Loja', reference: 'X', lines, total: 'R$ 51,00', paymentUrl: null, storeUrl }),
      renderShipmentUpdate({ ...shipment, storeUrl }),
      renderRefundSucceeded({ ...refund, storeUrl }),
    ];
    for (const email of emails('https://loja.exemplo.com.br')) {
      assert.ok(email.html.includes('href="https://loja.exemplo.com.br/"') && email.html.includes('Ir para a loja'));
      assert.ok(email.text.includes('Ir para a loja: https://loja.exemplo.com.br/'));
    }
    for (const email of emails(null)) assert.ok(!email.html.includes('Ir para a loja') && !email.text.includes('Ir para a loja'));
    for (const email of emails('javascript:alert(1)')) assert.ok(!email.html.includes('javascript:'));
  });
});

describe('renderStaffAlert', () => {
  it('renders lines and an optional action', () => {
    const email = renderStaffAlert({ title: 'Novo pedido\r\nfora do catálogo', lines: ['Cliente: Maria <m@x.com>'], actionUrl: 'https://app.example.com/order-requests', actionLabel: 'Ver solicitações' });
    assert.equal(email.subject, 'Novo pedido fora do catálogo');
    assert.ok(email.html.includes('Maria &lt;m@x.com&gt;'));
    assert.ok(email.text.includes('Ver solicitações: https://app.example.com/order-requests'));
    assert.ok(!renderStaffAlert({ title: 't', lines: ['l'] }).text.includes('Abrir'));
  });
});

describe('test orders (store in test mode)', () => {
  const NOTICE = 'Este é um pedido de TESTE: a loja está em modo de teste e nenhum pagamento real foi cobrado.';
  const lines = [{ description: 'Cabo', quantity: 1, unitPrice: 'R$ 25,50', total: 'R$ 25,50' }];
  const shipment = { event: 'shipped' as const, storeName: 'Loja', reference: 'ABC12345', buyerName: 'Maria', items: [{ description: 'Cabo', quantity: 1 }], carrier: 'Correios', trackingCode: 'AB123456789BR', trackingUrl: null, estimatedDelivery: null, contactEmail: null };
  const refund = { storeName: 'Loja', reference: 'ABC12345', buyerName: 'Maria', amount: 'R$ 25,00', full: true, contactEmail: null };

  it('prefixes the subject with [TESTE] and puts the notice first in the text and at the top of the html (confirmation, shipment, refund)', () => {
    const emails = [
      [renderOrderConfirmation({ storeName: 'Loja', reference: 'ABC12345', lines, total: 'R$ 25,50', paymentUrl: null, test: true }), renderOrderConfirmation({ storeName: 'Loja', reference: 'ABC12345', lines, total: 'R$ 25,50', paymentUrl: null })],
      [renderShipmentUpdate({ ...shipment, test: true }), renderShipmentUpdate(shipment)],
      [renderRefundSucceeded({ ...refund, test: true }), renderRefundSucceeded(refund)],
    ] as const;
    for (const [test, live] of emails) {
      assert.equal(test.subject, `[TESTE] ${live.subject}`);
      assert.ok(test.subject.startsWith('[TESTE] '));
      assert.equal(test.text.split('\n')[0], NOTICE, 'the first line of the text says it is a test');
      assert.ok(test.html.indexOf(NOTICE) > 0 && test.html.indexOf(NOTICE) < test.html.indexOf('<h1'), 'the notice precedes the title in the html');
      assert.ok(!live.subject.includes('[TESTE]') && !live.text.includes('TESTE') && !live.html.includes('TESTE'), 'live orders are untouched');
    }
  });

  it('keeps the subject on one line and escapes everything dynamic, notice included', () => {
    const hostile = renderShipmentUpdate({ ...shipment, storeName: 'Loja\r\nBcc: x@y.z', buyerName: '<script>alert(1)</script>', test: true });
    assert.ok(!/[\r\n]/.test(hostile.subject));
    assert.ok(hostile.subject.startsWith('[TESTE] '));
    assert.ok(!hostile.html.includes('<script>'));
    assert.ok(hostile.html.includes('&lt;script&gt;'));
    assert.ok(hostile.html.includes(NOTICE.replace(/&/g, '&amp;')), 'the fixed notice is rendered as text');
  });
});

describe('renderAnnouncement', () => {
  it('escapes the body before applying the markdown-lite rules', () => {
    const html = markdownLiteToHtml('# Manutenção <b>programada</b>\n\nOlá, **lojista**!\nLinha 2 <script>alert(1)</script>\n\n- item **um**\n* item dois\n\nVeja https://status.ponteguai.com/x?a=1&b=2. Fim\njavascript:alert(1) "quoted"');
    assert.ok(html.startsWith('<h2'));
    assert.ok(html.includes('Manutenção &lt;b&gt;programada&lt;/b&gt;</h2>'));
    assert.ok(html.includes('Olá, <strong>lojista</strong>!<br>Linha 2 &lt;script&gt;alert(1)&lt;/script&gt;'));
    assert.ok(html.includes('<li>item <strong>um</strong></li><li>item dois</li>'));
    assert.ok(html.includes('<a href="https://status.ponteguai.com/x?a=1&amp;b=2" style="color:#0b5fff">https://status.ponteguai.com/x?a=1&amp;b=2</a>. Fim'), html);
    assert.ok(html.includes('javascript:alert(1) &quot;quoted&quot;'));
    assert.ok(!/<script|<b>|href="javascript/i.test(html));
  });

  it('ends with the footer, keeps the subject on one line and marks tests', () => {
    const email = renderAnnouncement({ subject: 'Novos preços\r\nBcc: x@y.com', body: 'Texto.\r\n\r\nOutro parágrafo.' });
    assert.equal(email.subject, 'Novos preços Bcc: x@y.com');
    assert.ok(email.html.includes(escapeHtml(ANNOUNCEMENT_FOOTER)));
    assert.equal(email.text, `Texto.\n\nOutro parágrafo.\n\n--\n${ANNOUNCEMENT_FOOTER}`);
    assert.equal(renderAnnouncement({ subject: 'Aviso', body: 'x', test: true }).subject, '[TESTE] Aviso');
  });
});