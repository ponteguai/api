import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { TenantTransactionRunner } from '../../../shared/application/tenant-transaction-runner.port';
import { ConflictError, ValidationError } from '../../../shared/domain/errors';
import type { Product } from '../domain/product';
import type { ProductRepository } from './ports';
import { CreateProduct, randomSkuSuffix } from './use-cases';

const TENANT = '3f2c1d0e-8a7b-4c6d-9e5f-0a1b2c3d4e5f';

let transactions = 0;
const runner: TenantTransactionRunner = {
  run: async (_tenantId, work) => {
    transactions += 1;
    return work();
  },
  runAsUser: (_userId, work) => work(),
  runAsSystem: (work) => work(),
};

/** Rejects a SKU that already exists, like the unique index. */
class Products implements ProductRepository {
  skus = new Set<string>();
  inserted: Product[] = [];
  insert(product: Product) {
    if (this.skus.has(product.sku)) return Promise.reject(new ConflictError(`sku "${product.sku}" already exists`));
    this.skus.add(product.sku);
    this.inserted.push(product);
    return Promise.resolve();
  }
  update() {
    return Promise.resolve();
  }
  findById() {
    return Promise.resolve(null);
  }
  list() {
    return Promise.resolve([]);
  }
  count() {
    return Promise.resolve(0);
  }
  facets() {
    return Promise.resolve({ brands: [], tags: [] });
  }
}

const create = (products: Products, suffixes: string[]) =>
  new CreateProduct(runner, products, undefined, undefined, undefined, undefined, () => suffixes.shift() ?? 'LAST');

describe('CreateProduct: optional SKU', () => {
  it('generates a SKU from the name when it is missing or blank', async () => {
    const products = new Products();
    const created = await create(products, ['7K3F', 'AB23']).execute(TENANT, { name: 'Dior Sauvage Eau de Toilette', retailPriceCents: 10_000 });
    assert.equal(created.sku, 'DIOR-SAUVAGE-EAU-7K3F');
    const blank = await create(products, ['AB23']).execute(TENANT, { sku: '   ', name: 'Khamrah', retailPriceCents: 10_000 });
    assert.equal(blank.sku, 'KHAMRAH-AB23');
  });

  it('draws another suffix when the generated SKU is taken, each attempt in its own transaction', async () => {
    const products = new Products();
    products.skus.add('KHAMRAH-AAAA');
    products.skus.add('KHAMRAH-BBBB');
    transactions = 0;
    const created = await create(products, ['AAAA', 'BBBB', 'CCCC']).execute(TENANT, { name: 'Khamrah', retailPriceCents: 10_000 });
    assert.equal(created.sku, 'KHAMRAH-CCCC');
    assert.equal(transactions, 3);
    assert.equal(products.inserted.length, 1);
  });

  it('gives up after a few collisions instead of looping', async () => {
    const products = new Products();
    for (const suffix of ['A', 'B', 'C', 'D', 'E']) products.skus.add(`KHAMRAH-${suffix}`);
    await assert.rejects(create(products, ['A', 'B', 'C', 'D', 'E', 'F']).execute(TENANT, { name: 'Khamrah', retailPriceCents: 1 }), ConflictError);
  });

  it('keeps a given SKU and reports its conflict without retrying', async () => {
    const products = new Products();
    products.skus.add('MY-SKU');
    transactions = 0;
    await assert.rejects(create(products, ['ZZZZ']).execute(TENANT, { sku: 'MY-SKU', name: 'Khamrah', retailPriceCents: 1 }), ConflictError);
    assert.equal(transactions, 1);
    await assert.rejects(create(products, []).execute(TENANT, { sku: 'has space', name: 'Khamrah', retailPriceCents: 1 }), ValidationError);
  });

  it('random suffixes are 4 unambiguous characters', () => {
    for (let i = 0; i < 50; i += 1) assert.match(randomSkuSuffix(), /^[2-9A-HJKMNP-Z]{4}$/);
  });
});
