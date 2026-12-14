import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { renderOrderPlacedWhatsapp, renderRefundWhatsapp, renderShipmentWhatsapp } from './whatsapp-templates';

const order = { storeName: 'Loja Foz', reference: 'ABC12345', buyerName: 'Maria', lines: [{ description: 'Cabo USB', quantity: 2, total: 'R$ 51,00' }], total: 'R$ 51,00', paymentUrl: 'https://pay.example/pl_1' };
const shipment = { event: 'shipped' as const, storeName: 'Loja Foz', reference: 'ABC12345', buyerName: 'Maria', carrier: 'Correios', trackingCode: 'AB123456789BR', trackingUrl: 'https://rastreio.example/AB', estimatedDelivery: '09/03/2026' };
const refund = { storeName: 'Loja Foz', reference: 'ABC12345', buyerName: 'Maria', amount: 'R$ 25,00', full: true };

describe('WhatsApp templates', () => {
  it('order received: items, total, and the payment link when there is one', () => {
    const text = renderOrderPlacedWhatsapp(order);
    assert.match(text, /^Olá, Maria! Recebemos seu pedido \*ABC12345\* na Loja Foz\./);
    assert.ok(text.includes('- 2 x Cabo USB: R$ 51,00') && text.includes('Total: *R$ 51,00*') && text.includes('https://pay.example/pl_1'));
    assert.ok(renderOrderPlacedWhatsapp({ ...order, paymentUrl: null }).includes('Entraremos em contato'));
  });

  it('shipment: each event has its headline, and only a shipped one carries the tracking link', () => {
    const shipped = renderShipmentWhatsapp(shipment);
    assert.ok(shipped.includes('foi enviado') && shipped.includes('Código de rastreio: AB123456789BR') && shipped.includes('Rastrear: https://rastreio.example/AB') && shipped.includes('09/03/2026'));
    const delivered = renderShipmentWhatsapp({ ...shipment, event: 'delivered' });
    assert.ok(delivered.includes('foi entregue') && !delivered.includes('Rastrear') && !delivered.includes('Previsão'));
    assert.ok(renderShipmentWhatsapp({ ...shipment, event: 'problem' }).includes('problema na entrega'));
  });

  it('refund: full and partial', () => {
    assert.ok(renderRefundWhatsapp(refund).includes('valor total do seu pedido *ABC12345* na Loja Foz (R$ 25,00) foi estornado'));
    assert.ok(renderRefundWhatsapp({ ...refund, full: false }).includes('estorno parcial de R$ 25,00'));
  });

  it('links to the store\'s own frontend only when it has one, and marks test orders first', () => {
    assert.ok(renderRefundWhatsapp({ ...refund, storeUrl: 'https://loja.exemplo.com.br' }).includes('Ir para a loja: https://loja.exemplo.com.br/'));
    assert.ok(!renderRefundWhatsapp({ ...refund, storeUrl: null }).includes('Ir para a loja'));
    const test = renderOrderPlacedWhatsapp({ ...order, test: true });
    assert.ok(test.startsWith('*Este é um pedido de TESTE'));
    assert.ok(!renderOrderPlacedWhatsapp(order).includes('TESTE'));
  });

  it('flattens dynamic values to one line and drops links that are not http(s)', () => {
    const text = renderShipmentWhatsapp({ ...shipment, buyerName: 'Maria\nhttps://evil.example', storeName: 'Loja\r\nFoz', trackingUrl: 'javascript:alert(1)', storeUrl: 'data:text/html,x' });
    assert.ok(text.startsWith('Olá, Maria https://evil.example!'));
    assert.ok(!text.includes('javascript:') && !text.includes('data:') && text.includes('Loja Foz'));
    assert.equal(text.split('\n')[0], 'Olá, Maria https://evil.example!');
  });
});
