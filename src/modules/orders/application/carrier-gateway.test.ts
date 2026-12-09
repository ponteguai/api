import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ValidationError } from '../../../shared/domain/errors';
import { CARRIER_CATALOG } from '../domain/carrier-catalog';
import { carrierDescriptor, resolveCarrierDescriptor, shipmentTrackingUrl } from '../domain/carriers';
import { CarrierRegistry, CatalogCarrier, defaultGateways, ManualCarrier, prepareCarrierFields } from './carrier-gateway';
import { FakeCarrierGateway } from './testing/fake-carrier-gateway';

describe('carrier catalog', () => {
  it('ships every carrier a Brazil/Paraguay reseller uses, with unique codes and valid patterns and templates', () => {
    const codes = CARRIER_CATALOG.map((carrier) => carrier.code);
    for (const expected of ['correios', 'jadlog', 'loggi', 'total_express', 'azul_cargo', 'braspress', 'rapidao_cometa', 'jamef', 'mercado_envios', 'dhl', 'fedex', 'ups', 'outro']) {
      assert.ok(codes.includes(expected), expected);
    }
    assert.equal(new Set(codes).size, codes.length);
    for (const carrier of CARRIER_CATALOG) {
      if (carrier.codePattern) {
        assert.doesNotThrow(() => new RegExp(carrier.codePattern!));
        if (carrier.codeExample) assert.match(carrier.uppercase ? carrier.codeExample.toUpperCase() : carrier.codeExample, new RegExp(carrier.codePattern), `${carrier.code} example matches its own pattern`);
      }
      if (carrier.trackingUrlTemplate) {
        assert.ok(carrier.trackingUrlTemplate.startsWith('https://'), carrier.code);
        assert.ok(carrier.trackingUrlTemplate.includes('{code}'), carrier.code);
      }
      if (carrier.landingPageUrl) assert.ok(carrier.landingPageUrl.startsWith('https://'), carrier.code);
    }
  });

  it('builds tracking links from the carrier code or an exact free-text name, and nothing for unknown carriers', () => {
    assert.equal(shipmentTrackingUrl({ carrierCode: 'correios', carrier: null, trackingCode: 'ab123456789br' }), 'https://rastreamento.correios.com.br/app/index.php?objetos=AB123456789BR');
    assert.equal(shipmentTrackingUrl({ carrierCode: null, carrier: 'CORREIOS', trackingCode: 'AB123456789BR' })?.startsWith('https://rastreamento.correios.com.br/'), true);
    assert.equal(shipmentTrackingUrl({ carrierCode: null, carrier: 'Sedex', trackingCode: 'AB123456789BR' })?.startsWith('https://rastreamento.correios.com.br/'), true);
    assert.equal(shipmentTrackingUrl({ carrierCode: null, carrier: 'Transportadora do Zé', trackingCode: 'X1' }), null);
    assert.equal(shipmentTrackingUrl({ carrierCode: 'outro', carrier: 'Zé', trackingCode: 'X1' }), null);
    assert.equal(shipmentTrackingUrl({ carrierCode: 'correios', carrier: null, trackingCode: null }), null);
    assert.equal(shipmentTrackingUrl({ carrierCode: null, carrier: 'Correios do Brasil e Cia', trackingCode: 'AB123456789BR' }), null, 'only exact names count');
    assert.equal(resolveCarrierDescriptor(null, 'Mercado   Envios')?.code, 'mercado_envios');
    assert.equal(carrierDescriptor('nope'), null);
  });

  it('url-encodes the code it puts in a link', () => {
    assert.equal(shipmentTrackingUrl({ carrierCode: 'ups', carrier: null, trackingCode: '1Z999AA10123456784' })?.includes('1Z999AA10123456784'), true);
    const odd = shipmentTrackingUrl({ carrierCode: 'jadlog', carrier: null, trackingCode: 'a&b=c' });
    assert.ok(!odd || !odd.includes('a&b=c'));
  });
});

describe('CarrierRegistry', () => {
  it('lists the catalog as gateways, falls back to the manual carrier and reports capabilities', () => {
    const registry = new CarrierRegistry();
    assert.equal(registry.list().length, CARRIER_CATALOG.length);
    assert.ok(registry.list().every((view) => !view.capabilities.fetchTrackingEvents && !view.capabilities.webhook));
    assert.equal(registry.pollable().length, 0);
    assert.equal(registry.resolve(null, 'Fulano Transportes').code, 'outro');
    assert.equal(registry.resolve(null, null).code, 'outro');
    assert.equal(registry.resolve('jadlog', 'whatever').code, 'jadlog');
    assert.equal(registry.resolve('unknown', 'Loggi').code, 'loggi');
    assert.equal(registry.get('unknown'), null);
    assert.ok(registry.get('outro') instanceof ManualCarrier);
    assert.equal(new ManualCarrier().buildTrackingUrl('X1'), null);
  });

  it('plugs in a real integration without touching anything else', () => {
    const fake = new FakeCarrierGateway();
    const registry = new CarrierRegistry([...defaultGateways(), fake]);
    assert.equal(registry.get('fakecarrier'), fake);
    assert.deepEqual(registry.pollable(), [fake]);
    const view = registry.list().find((item) => item.code === 'fakecarrier')!;
    assert.deepEqual(view.capabilities, { fetchTrackingEvents: true, webhook: true });
    assert.equal(new CarrierRegistry([]).resolve(null, null).code, 'outro', 'the manual carrier is always there');
  });
});

describe('prepareCarrierFields', () => {
  const registry = new CarrierRegistry();

  it('fills the carrier name from the code and normalizes the tracking code', () => {
    const result = prepareCarrierFields(registry, { carrierCode: 'correios', trackingCode: ' ab 123456789 br ' }, null);
    assert.deepEqual(result, { carrierCode: 'correios', carrier: 'Correios', trackingCode: 'AB123456789BR' });
    assert.equal(prepareCarrierFields(registry, { carrierCode: 'correios', carrier: 'Sedex' }, null).carrier, 'Sedex', 'a typed name wins');
  });

  it('rejects an unknown carrier code and a code that does not look like the carrier\'s, with a hint', () => {
    assert.throws(() => prepareCarrierFields(registry, { carrierCode: 'nope' }, null), ValidationError);
    assert.throws(
      () => prepareCarrierFields(registry, { carrierCode: 'correios', trackingCode: '123' }, null),
      (error: unknown) => error instanceof ValidationError && /Correios/.test(error.message) && /AB123456789BR/.test(error.message) && /force/.test(error.message),
    );
  });

  it('lets force save an odd code anyway, and never validates free-text carriers', () => {
    assert.equal(prepareCarrierFields(registry, { carrierCode: 'correios', trackingCode: '123' }, null, true).trackingCode, '123');
    assert.equal(prepareCarrierFields(registry, { carrier: 'Transportadora do Zé', trackingCode: 'zé 123' }, null).trackingCode, 'zé123');
    assert.equal(prepareCarrierFields(registry, { carrierCode: 'outro', trackingCode: 'anything-1' }, null).trackingCode, 'anything-1');
  });

  it('checks a code-only edit against the shipment\'s current carrier, and an exact free-text name counts as that carrier', () => {
    assert.throws(() => prepareCarrierFields(registry, { trackingCode: '123' }, { carrier: 'Correios', carrierCode: 'correios' }), ValidationError);
    assert.throws(() => prepareCarrierFields(registry, { trackingCode: '123' }, { carrier: 'Correios', carrierCode: null }), ValidationError);
    assert.equal(prepareCarrierFields(registry, { trackingCode: 'ab123456789br' }, { carrier: 'Correios', carrierCode: null }).trackingCode, 'AB123456789BR');
    assert.equal(prepareCarrierFields(registry, { trackingCode: '123' }, { carrier: 'Zé', carrierCode: null }).trackingCode, '123');
    assert.deepEqual(prepareCarrierFields(registry, { notes: 'x' }, null), { notes: 'x' });
  });

  it('works for any catalog entry', () => {
    const gateway = new CatalogCarrier(carrierDescriptor('ups')!);
    assert.equal(gateway.normalizeTrackingCode('1z 999 aa1 01234 56784'), '1Z999AA10123456784');
    assert.equal(gateway.validateTrackingCode('1Z999AA10123456784'), true);
    assert.equal(gateway.validateTrackingCode('1Z999'), false);
  });
});
