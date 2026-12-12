import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ValidationError } from '../../../shared/domain/errors';
import { EMPTY_STORE_SETTINGS, applyStoreSettings } from './store-settings';

describe('applyStoreSettings', () => {
  it('normalizes valid values', () => {
    const settings = applyStoreSettings(EMPTY_STORE_SETTINGS, {
      description: '  Importados do Paraguai  ',
      logoUrl: 'https://cdn.example.com/logo.png',
      primaryColor: '#1A2B3C',
      contactEmail: ' Contato@Loja.com.br ',
      contactPhone: '+55 (45) 99999-0000',
      allowedOrigins: ['https://Loja.Example.com', 'https://loja.example.com', 'https://outra.example.com:8443'],
    });
    assert.deepEqual(settings, {
      description: 'Importados do Paraguai',
      logoUrl: 'https://cdn.example.com/logo.png',
      primaryColor: '#1a2b3c',
      contactEmail: 'contato@loja.com.br',
      contactPhone: '+55 (45) 99999-0000',
      allowedOrigins: ['https://loja.example.com', 'https://outra.example.com:8443'],
      notifyBuyersOnShipment: true,
      notifyBuyersOnRefund: true,
      notifyBuyersWhatsappOnOrder: false,
      notifyBuyersWhatsappOnShipment: false,
      notifyBuyersWhatsappOnRefund: false,
    });
  });

  it('turns the buyer WhatsApp messages on and off one by one (off by default), and only takes booleans', () => {
    const keys = ['notifyBuyersWhatsappOnOrder', 'notifyBuyersWhatsappOnShipment', 'notifyBuyersWhatsappOnRefund'] as const;
    for (const key of keys) assert.equal(EMPTY_STORE_SETTINGS[key], false, `${key} off by default`);
    const on = applyStoreSettings(EMPTY_STORE_SETTINGS, { notifyBuyersWhatsappOnShipment: true });
    assert.deepEqual(keys.map((key) => on[key]), [false, true, false]);
    assert.equal(applyStoreSettings(on, { description: 'x' }).notifyBuyersWhatsappOnShipment, true, 'kept when not sent');
    for (const key of keys) for (const bad of ['true', 1, null]) assert.throws(() => applyStoreSettings(EMPTY_STORE_SETTINGS, { [key]: bad }), ValidationError);
  });

  it('turns buyer refund e-mails on and off, independently of the shipment ones', () => {
    assert.equal(EMPTY_STORE_SETTINGS.notifyBuyersOnRefund, true, 'on by default');
    const off = applyStoreSettings(EMPTY_STORE_SETTINGS, { notifyBuyersOnRefund: false });
    assert.deepEqual([off.notifyBuyersOnRefund, off.notifyBuyersOnShipment], [false, true]);
    assert.equal(applyStoreSettings(off, { description: 'x' }).notifyBuyersOnRefund, false, 'kept when not sent');
    for (const bad of ['false', 0, null]) assert.throws(() => applyStoreSettings(EMPTY_STORE_SETTINGS, { notifyBuyersOnRefund: bad }), ValidationError);
  });

  it('turns buyer shipment e-mails on and off, and only takes booleans', () => {
    assert.equal(EMPTY_STORE_SETTINGS.notifyBuyersOnShipment, true, 'on by default');
    const off = applyStoreSettings(EMPTY_STORE_SETTINGS, { notifyBuyersOnShipment: false });
    assert.equal(off.notifyBuyersOnShipment, false);
    assert.equal(applyStoreSettings(off, { description: 'só texto' }).notifyBuyersOnShipment, false, 'kept when not sent');
    for (const bad of ['false', 0, null, 'yes']) {
      assert.throws(() => applyStoreSettings(EMPTY_STORE_SETTINGS, { notifyBuyersOnShipment: bad }), ValidationError);
    }
  });

  it('accepts our own storage URL as a logo even over http (local development), and nothing else over http', () => {
    const own = (url: string) => url.startsWith('http://localhost:3001/v1/dev-uploads/');
    const logo = 'http://localhost:3001/v1/dev-uploads/t/s/logo/x.png';
    assert.equal(applyStoreSettings(EMPTY_STORE_SETTINGS, { logoUrl: logo }, { isOwnUrl: own }).logoUrl, logo);
    assert.throws(() => applyStoreSettings(EMPTY_STORE_SETTINGS, { logoUrl: logo }), ValidationError);
    assert.throws(() => applyStoreSettings(EMPTY_STORE_SETTINGS, { logoUrl: 'http://elsewhere.example.com/x.png' }, { isOwnUrl: own }), ValidationError);
    assert.throws(() => applyStoreSettings(EMPTY_STORE_SETTINGS, { logoUrl: 'http://user:pw@localhost:3001/v1/dev-uploads/x.png' }, { isOwnUrl: () => true }), ValidationError);
  });

  it('keeps what is not sent and clears with null or an empty string', () => {
    const filled = applyStoreSettings(EMPTY_STORE_SETTINGS, { description: 'x y', contactEmail: 'a@b.co', allowedOrigins: ['https://a.example.com'] });
    const updated = applyStoreSettings(filled, { description: null, contactEmail: '', primaryColor: '#000000' });
    assert.equal(updated.description, null);
    assert.equal(updated.contactEmail, null);
    assert.equal(updated.primaryColor, '#000000');
    assert.deepEqual(updated.allowedOrigins, ['https://a.example.com']);
    assert.deepEqual(applyStoreSettings(updated, { allowedOrigins: [] }).allowedOrigins, []);
  });

  it('rejects unsafe or malformed values', () => {
    const bad: Record<string, unknown>[] = [
      { logoUrl: 'http://cdn.example.com/logo.png' },
      { logoUrl: 'javascript:alert(1)' },
      { logoUrl: 'https://user:pass@cdn.example.com/x.png' },
      { logoUrl: 'not a url' },
      { primaryColor: 'red' },
      { primaryColor: '#12345' },
      { contactEmail: 'not-an-email' },
      { contactPhone: 'call me' },
      { description: 'x'.repeat(501) },
      { allowedOrigins: 'https://a.example.com' },
      { allowedOrigins: ['http://insecure.example.com'] },
      { allowedOrigins: ['https://a.example.com/path'] },
      { allowedOrigins: ['http://localhost:3000'] },
      { allowedOrigins: ['null'] },
      { allowedOrigins: Array.from({ length: 11 }, (_, i) => `https://s${i}.example.com`) },
    ];
    for (const input of bad) assert.throws(() => applyStoreSettings(EMPTY_STORE_SETTINGS, input), ValidationError, JSON.stringify(input).slice(0, 80));
  });
});
