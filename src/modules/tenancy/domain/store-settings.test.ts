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
      externalFrontendUrl: 'https://Loja.Example.com',
      allowedOrigins: ['https://Loja.Example.com', 'https://outra.example.com:8443', 'https://outra.example.com:8443'],
    });
    assert.deepEqual(settings, {
      description: 'Importados do Paraguai',
      logoUrl: 'https://cdn.example.com/logo.png',
      primaryColor: '#1a2b3c',
      contactEmail: 'contato@loja.com.br',
      contactPhone: '+55 (45) 99999-0000',
      externalFrontendUrl: 'https://loja.example.com',
      allowedOrigins: ['https://outra.example.com:8443'],
      notifyBuyersOnShipment: true,
      notifyBuyersOnRefund: true,
      notifyBuyersWhatsappOnOrder: false,
      notifyBuyersWhatsappOnShipment: false,
      notifyBuyersWhatsappOnRefund: false,
      notifyBuyersWhatsappOnUnpaid: false,
      handoffAlertPhone: null,
      notifyBuyersReviewEmail: true,
      notifyBuyersReviewWhatsapp: false,
      banners: [],
    });
  });

  it('keeps the staff handoff alert number private-format only: digits with an optional +, null clears it', () => {
    const set = applyStoreSettings(EMPTY_STORE_SETTINGS, { handoffAlertPhone: ' +55 (45) 99999-0002 ' });
    assert.equal(set.handoffAlertPhone, '+55 (45) 99999-0002');
    assert.equal(applyStoreSettings(set, { description: 'x' }).handoffAlertPhone, '+55 (45) 99999-0002', 'kept when not sent');
    assert.equal(applyStoreSettings(set, { handoffAlertPhone: null }).handoffAlertPhone, null);
    assert.throws(() => applyStoreSettings(EMPTY_STORE_SETTINGS, { handoffAlertPhone: 'call me' }), ValidationError);
    const unpaid = applyStoreSettings(EMPTY_STORE_SETTINGS, { notifyBuyersWhatsappOnUnpaid: true });
    assert.equal(unpaid.notifyBuyersWhatsappOnUnpaid, true);
    assert.throws(() => applyStoreSettings(EMPTY_STORE_SETTINGS, { notifyBuyersWhatsappOnUnpaid: 'yes' }), ValidationError);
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
    const filled = applyStoreSettings(EMPTY_STORE_SETTINGS, { description: 'x y', contactEmail: 'a@b.co', externalFrontendUrl: 'https://a.example.com', allowedOrigins: ['https://b.example.com'] });
    const updated = applyStoreSettings(filled, { description: null, contactEmail: '', primaryColor: '#000000' });
    assert.equal(updated.description, null);
    assert.equal(updated.contactEmail, null);
    assert.equal(updated.primaryColor, '#000000');
    assert.deepEqual([updated.externalFrontendUrl, updated.allowedOrigins], ['https://a.example.com', ['https://b.example.com']]);
    assert.deepEqual(applyStoreSettings(updated, { allowedOrigins: [] }).allowedOrigins, []);
  });

  it('has a main address and up to 3 "also allowed" origins, which need the main address', () => {
    const origins = ['https://a.example.com', 'https://b.example.com', 'https://c.example.com'];
    const set = applyStoreSettings(EMPTY_STORE_SETTINGS, { externalFrontendUrl: ' https://main.example.com ', allowedOrigins: origins });
    assert.deepEqual([set.externalFrontendUrl, set.allowedOrigins], ['https://main.example.com', origins]);
    // moving an extra origin to the main address takes it out of the extras
    const moved = applyStoreSettings(set, { externalFrontendUrl: 'https://b.example.com' });
    assert.deepEqual(moved.allowedOrigins, ['https://a.example.com', 'https://c.example.com']);
    // clearing the main address clears the extras with it, but extras cannot be sent without a main address
    const cleared = applyStoreSettings(set, { externalFrontendUrl: null });
    assert.deepEqual([cleared.externalFrontendUrl, cleared.allowedOrigins], [null, []]);
    assert.throws(() => applyStoreSettings(EMPTY_STORE_SETTINGS, { allowedOrigins: origins }), ValidationError);
    assert.throws(() => applyStoreSettings(EMPTY_STORE_SETTINGS, { externalFrontendUrl: 'https://main.example.com', allowedOrigins: [...origins, 'https://d.example.com'] }), ValidationError);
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
      { externalFrontendUrl: 'http://insecure.example.com' },
      { externalFrontendUrl: 'https://a.example.com/path' },
      { externalFrontendUrl: 'http://localhost:3000' },
      { externalFrontendUrl: ['https://a.example.com'] },
      { externalFrontendUrl: 'https://a.example.com', allowedOrigins: ['http://insecure.example.com'] },
      { externalFrontendUrl: 'https://a.example.com', allowedOrigins: ['https://a.example.com/path'] },
      { externalFrontendUrl: 'https://a.example.com', allowedOrigins: ['http://localhost:3000'] },
      { externalFrontendUrl: 'https://a.example.com', allowedOrigins: ['null'] },
      { externalFrontendUrl: 'https://a.example.com', allowedOrigins: Array.from({ length: 4 }, (_, i) => `https://s${i}.example.com`) },
    ];
    for (const input of bad) assert.throws(() => applyStoreSettings(EMPTY_STORE_SETTINGS, input), ValidationError, JSON.stringify(input).slice(0, 80));
  });
});
