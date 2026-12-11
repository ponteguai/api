import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ImageReferences } from '../../../shared/application/image-references.port';
import type { TenantTransactionRunner } from '../../../shared/application/tenant-transaction-runner.port';
import { ValidationError } from '../../../shared/domain/errors';
import type { StoreRepository } from '../../tenancy/application/ports';
import { UpdateStore } from '../../tenancy/application/use-cases';
import { newStore, type Store } from '../../tenancy/domain/tenancy';
import { newProduct, type Product } from '../domain/product';
import type { ProductRepository } from './ports';
import { CreateProduct, UpdateProduct } from './use-cases';

const TENANT = '3f2c1d0e-8a7b-4c6d-9e5f-0a1b2c3d4e5f';
const PRODUCT = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const STORE = '11111111-2222-4333-8444-555555555555';
const OWN = 'http://localhost:3001/v1/dev-uploads/';

const events: string[] = [];
const runner: TenantTransactionRunner = {
  run: async (_tenantId, work) => {
    events.push('tx:start');
    try {
      return await work();
    } finally {
      events.push('tx:end');
    }
  },
  runAsUser: (_userId, work) => work(),
  runAsSystem: (work) => work(),
};

function guard(rejectWith?: Error): ImageReferences & { checked: string[][] } {
  const checked: string[][] = [];
  return {
    checked,
    owns: (url) => url.startsWith(OWN),
    assertUsable: (_tenantId, urls) => {
      events.push('guard');
      checked.push([...urls]);
      return rejectWith ? Promise.reject(rejectWith) : Promise.resolve();
    },
  };
}

class Products implements ProductRepository {
  rows = new Map<string, Product>();
  insert(product: Product) {
    this.rows.set(product.id, product);
    return Promise.resolve();
  }
  update(product: Product) {
    this.rows.set(product.id, product);
    return Promise.resolve();
  }
  findById(id: string) {
    return Promise.resolve(this.rows.get(id) ?? null);
  }
  list() {
    return Promise.resolve([...this.rows.values()]);
  }
  count() {
    return Promise.resolve(this.rows.size);
  }
  facets() {
    return Promise.resolve({ brands: [], tags: [] });
  }
}

const input = { sku: 'CAB-1', name: 'Cabo', retailPriceCents: 1000 };

describe('product image references', () => {
  it('checks our own images before the transaction, and a refusal saves nothing', async () => {
    events.length = 0;
    const products = new Products();
    const own = `${OWN}${TENANT}/s/product/x.png`;
    const created = await new CreateProduct(runner, products, () => PRODUCT, undefined, guard()).execute(TENANT, { ...input, imageUrls: [own, 'https://cdn.example.com/a.png'] });
    assert.deepEqual(events, ['guard', 'tx:start', 'tx:end'], 'the (network) storage check never runs inside the database transaction');
    assert.deepEqual(created.imageUrls, [own, 'https://cdn.example.com/a.png']);

    const refusing = new Products();
    await assert.rejects(new CreateProduct(runner, refusing, () => PRODUCT, undefined, guard(new ValidationError('not yours'))).execute(TENANT, { ...input, imageUrls: [own] }), ValidationError);
    assert.equal(refusing.rows.size, 0);
  });

  it('on update, only images new to the product are checked', async () => {
    const products = new Products();
    const old = `${OWN}${TENANT}/s/product/old.png`;
    const fresh = `${OWN}${TENANT}/s/product/new.png`;
    products.rows.set(PRODUCT, newProduct({ id: PRODUCT, tenantId: TENANT, ...input, imageUrls: [old] }, new Date(), { isOwnUrl: (url) => url.startsWith(OWN) }));

    const images = guard();
    const updated = await new UpdateProduct(runner, products, images).execute(TENANT, PRODUCT, { imageUrls: [old, fresh] });
    assert.deepEqual(images.checked, [[fresh]]);
    assert.deepEqual(updated.imageUrls, [old, fresh]);

    const untouched = guard();
    await new UpdateProduct(runner, products, untouched).execute(TENANT, PRODUCT, { name: 'Outro nome' });
    assert.deepEqual(untouched.checked, [], 'edits that do not touch images do not talk to the storage');
  });

  it('on a store, checks a new own logo (and keeps accepting the current one)', async () => {
    const store: Store = newStore({ id: STORE, tenantId: TENANT, name: 'Loja', slug: 'loja-x' }, new Date());
    const repo = {
      findById: () => Promise.resolve(store),
      paymentsModes: () => Promise.resolve(new Map()),
      update: (updated: Store) => {
        Object.assign(store, updated);
        return Promise.resolve();
      },
    } as unknown as StoreRepository;
    const logo = `${OWN}${TENANT}/${STORE}/logo/x.png`;

    const images = guard();
    const updated = await new UpdateStore(runner, repo, images).execute(TENANT, STORE, { logoUrl: logo });
    assert.equal(updated.logoUrl, logo);
    assert.deepEqual(images.checked, [[logo]]);

    const again = guard();
    await new UpdateStore(runner, repo, again).execute(TENANT, STORE, { logoUrl: logo, description: 'mesma logo' });
    assert.deepEqual(again.checked, [], 'unchanged logo');

    await assert.rejects(new UpdateStore(runner, repo, guard(new ValidationError('no'))).execute(TENANT, STORE, { logoUrl: `${OWN}${TENANT}/${STORE}/logo/y.png` }), ValidationError);
    assert.equal(store.logoUrl, logo, 'a refused logo changes nothing');
  });
});
