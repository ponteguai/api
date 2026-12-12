import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { toWhatsAppText } from './whatsapp-text';

describe('toWhatsAppText', () => {
  it('turns Markdown bullets, bold and headings into what WhatsApp shows', () => {
    const model = 'Temos os seguintes perfumes disponíveis:\n\n*   perfume 1: R$ 10,00\n*   **perfume 2**: R$ 11,00\n\n\n## Entrega\n• Correios';
    assert.equal(toWhatsAppText(model), 'Temos os seguintes perfumes disponíveis:\n\n- perfume 1: R$ 10,00\n- *perfume 2*: R$ 11,00\n\n*Entrega*\n- Correios');
  });

  it('keeps links readable and leaves plain text alone', () => {
    assert.equal(toWhatsAppText('Foto: [Sauvage](https://cdn.example.com/a.jpg)'), 'Foto: Sauvage: https://cdn.example.com/a.jpg');
    assert.equal(toWhatsAppText('Olá! Como posso ajudar? *promoção* 2*3=6'), 'Olá! Como posso ajudar? *promoção* 2*3=6');
  });
});
