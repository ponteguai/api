import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ValidationError } from '../../../shared/domain/errors';
import { applyProductUpdate, generateSku, isBlankSku, newProduct, parseCatalogFilter, unitPriceFor } from './product';

const base = { id: 'p1', tenantId: 't1', sku: 'IPH-15', name: 'iPhone 15', retailPriceCents: 500_000 };

describe('newProduct', () => {
  it('creates an active product', () => {
    const product = newProduct({ ...base, wholesalePriceCents: 450_000 }, new Date(0));
    assert.equal(product.active, true);
    assert.equal(product.wholesalePriceCents, 450_000);
    assert.equal(product.description, null);
  });

  it('rejects non-integer, negative and unsafe prices', () => {
    for (const bad of [10.5, -1, Number.MAX_SAFE_INTEGER + 1, '100', null]) {
      assert.throws(() => newProduct({ ...base, retailPriceCents: bad }, new Date()), ValidationError);
    }
    assert.throws(() => newProduct({ ...base, wholesalePriceCents: -5 }, new Date()), ValidationError);
  });

  it('rejects invalid sku and empty name', () => {
    assert.throws(() => newProduct({ ...base, sku: 'has space' }, new Date()), ValidationError);
    assert.throws(() => newProduct({ ...base, name: '   ' }, new Date()), ValidationError);
  });

  it('accepts only a few https image URLs', () => {
    assert.deepEqual(newProduct({ ...base, imageUrls: ['https://cdn.example.com/a.jpg'] }, new Date()).imageUrls, [
      'https://cdn.example.com/a.jpg',
    ]);
    assert.deepEqual(newProduct(base, new Date()).imageUrls, []);
    for (const bad of [['http://cdn.example.com/a.jpg'], ['javascript:alert(1)'], ['not a url at all'], 'https://x.com/a.jpg', Array(9).fill('https://cdn.example.com/a.jpg')]) {
      assert.throws(() => newProduct({ ...base, imageUrls: bad }, new Date()), ValidationError);
    }
  });

  it('also accepts URLs of our own storage over http (local development), but no other http URL', () => {
    const own = (url: string) => url.startsWith('http://localhost:3001/v1/dev-uploads/');
    const url = 'http://localhost:3001/v1/dev-uploads/t/s/product/x.png';
    assert.deepEqual(newProduct({ ...base, imageUrls: [url] }, new Date(), { isOwnUrl: own }).imageUrls, [url]);
    assert.throws(() => newProduct({ ...base, imageUrls: [url] }, new Date()), ValidationError);
    assert.throws(() => newProduct({ ...base, imageUrls: ['http://localhost:3001/other/x.png'] }, new Date(), { isOwnUrl: own }), ValidationError);
    assert.deepEqual(applyProductUpdate(newProduct(base, new Date()), { imageUrls: [url] }, { isOwnUrl: own }).imageUrls, [url]);
  });
});

describe('brand and tags', () => {
  it('starts without brand or tags', () => {
    const product = newProduct(base, new Date());
    assert.equal(product.brand, null);
    assert.deepEqual(product.tags, []);
  });

  it('keeps the brand as typed, with single spaces; empty clears it', () => {
    assert.equal(newProduct({ ...base, brand: '  Yves   Saint Laurent ' }, new Date()).brand, 'Yves Saint Laurent');
    assert.equal(newProduct({ ...base, brand: '   ' }, new Date()).brand, null);
    assert.throws(() => newProduct({ ...base, brand: 'x'.repeat(81) }, new Date()), ValidationError);
    assert.throws(() => newProduct({ ...base, brand: 42 }, new Date()), ValidationError);
  });

  it('stores tags lowercase, single-spaced and unique', () => {
    const product = newProduct({ ...base, tags: [' Masculino ', 'masculino', 'Eau  de Parfum', 'ÂMBAR'] }, new Date());
    assert.deepEqual(product.tags, ['masculino', 'eau de parfum', 'âmbar']);
  });

  it('rejects bad tag lists', () => {
    for (const bad of ['masculino', [''], ['a,b'], ['x'.repeat(41)], [1], Array.from({ length: 21 }, (_, i) => `t${i}`)]) {
      assert.throws(() => newProduct({ ...base, tags: bad }, new Date()), ValidationError);
    }
  });

  it('updates or clears brand and tags, and keeps them when absent', () => {
    const product = newProduct({ ...base, brand: 'Dior', tags: ['masculino'] }, new Date());
    assert.deepEqual(applyProductUpdate(product, { name: 'Sauvage' }).tags, ['masculino']);
    assert.equal(applyProductUpdate(product, { name: 'Sauvage' }).brand, 'Dior');
    const cleared = applyProductUpdate(product, { brand: null, tags: null });
    assert.equal(cleared.brand, null);
    assert.deepEqual(cleared.tags, []);
    assert.deepEqual(applyProductUpdate(product, { tags: ['Feminino'] }).tags, ['feminino']);
  });
});

describe('parseCatalogFilter', () => {
  it('normalizes the brand and tags like the stored values', () => {
    assert.deepEqual(parseCatalogFilter({ brand: ' Dior ', tags: ['Masculino', 'masculino'] }), { brand: 'Dior', tags: ['masculino'] });
    assert.deepEqual(parseCatalogFilter({ tags: 'Feminino' }), { tags: ['feminino'] });
    assert.deepEqual(parseCatalogFilter({ brand: '', tags: [] }), {});
  });

  it('caps the number of tags', () => {
    assert.throws(() => parseCatalogFilter({ tags: ['a', 'b', 'c', 'd', 'e', 'f'] }), ValidationError);
  });
});

describe('generateSku', () => {
  it('builds a readable SKU from the first words of the name, without accents', () => {
    assert.equal(generateSku('Dior Sauvage Eau de Toilette 100ml', '7K3F'), 'DIOR-SAUVAGE-EAU-7K3F');
    assert.equal(generateSku('  Lancôme   La Vie Est Belle ', 'AB23'), 'LANCOME-LA-VIE-AB23');
    assert.equal(generateSku('Maison Francis Kurkdjian Baccarat', 'Z9Z9'), 'MAISON-FRANCIS-KURKDJIAN-Z9Z9', 'words are cut at 10 characters');
  });

  it('falls back to PROD and always produces a valid SKU', () => {
    assert.equal(generateSku('★★★', 'AB23'), 'PROD-AB23');
    assert.equal(generateSku(undefined, 'AB23'), 'PROD-AB23');
    const long = generateSku('Abcdefghijklmnop Qrstuvwxyzabcd Efghijklmnopqr Stuv', 'WXYZ');
    assert.ok(long.length <= 64);
    assert.equal(newProduct({ ...base, sku: long }, new Date()).sku, long);
  });

  it('newProduct still requires a SKU: generating one is the use case\'s job', () => {
    assert.ok(isBlankSku(undefined) && isBlankSku(null) && isBlankSku('   ') && !isBlankSku('A'));
    assert.throws(() => newProduct({ ...base, sku: '  ' }, new Date()), ValidationError);
  });
});

describe('unitPriceFor', () => {
  it('uses wholesale price only for wholesale customers when available', () => {
    assert.equal(unitPriceFor({ retailPriceCents: 100, wholesalePriceCents: 80 }, 'wholesale'), 80);
    assert.equal(unitPriceFor({ retailPriceCents: 100, wholesalePriceCents: 80 }, 'retail'), 100);
    assert.equal(unitPriceFor({ retailPriceCents: 100, wholesalePriceCents: null }, 'wholesale'), 100);
  });
});
