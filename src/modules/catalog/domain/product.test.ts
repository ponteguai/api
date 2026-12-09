import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ValidationError } from '../../../shared/domain/errors';
import { applyProductUpdate, newProduct, unitPriceFor } from './product';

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

describe('unitPriceFor', () => {
  it('uses wholesale price only for wholesale customers when available', () => {
    assert.equal(unitPriceFor({ retailPriceCents: 100, wholesalePriceCents: 80 }, 'wholesale'), 80);
    assert.equal(unitPriceFor({ retailPriceCents: 100, wholesalePriceCents: 80 }, 'retail'), 100);
    assert.equal(unitPriceFor({ retailPriceCents: 100, wholesalePriceCents: null }, 'wholesale'), 100);
  });
});
