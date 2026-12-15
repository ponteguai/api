import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { CreateProduct } from '../../catalog/application/use-cases';
import { DrizzleProductRepository } from '../../catalog/infrastructure/drizzle-product.repository';
import { UpdateStore } from '../../tenancy/application/use-cases';
import { DrizzleStoreRepository } from '../../tenancy/infrastructure/drizzle-repositories';
import { createSeedKit } from '../../../shared/infrastructure/persistence/testing/seed';
import * as schema from '../../../shared/infrastructure/persistence/schema';
import { LocalStorage } from './local-storage';
import { DrizzleReferencedImageReader } from './referenced-images';

const url = process.env.TEST_DATABASE_URL;

describe('storage references against a migrated database', { skip: url ? false : 'TEST_DATABASE_URL is not set' }, () => {
  let kit: ReturnType<typeof createSeedKit>;
  before(() => {
    kit = createSeedKit(url!);
  });
  after(() => kit.close());

  it('collects the keys referenced by products and store logos of every tenant, and only ours', async () => {
    const base = 'http://localhost:3001/v1/dev-uploads';
    const storage = new LocalStorage({ directory: '.uploads-unused', publicBaseUrl: base, secret: Buffer.alloc(32) });
    const a = await kit.tenant();
    const b = await kit.tenant();
    const own = (tenantId: string, storeId: string, purpose: string) => `${tenantId}/${storeId}/${purpose}/${randomUUID()}.png`;
    const productKey = own(a.tenant.id, a.store.id, 'product');
    const logoKey = own(b.tenant.id, b.store.id, 'logo');
    const bannerKey = own(b.tenant.id, b.store.id, 'banner');
    const mobileBannerKey = own(b.tenant.id, b.store.id, 'banner');
    const images = { owns: (u: string) => u.startsWith(base), assertUsable: () => Promise.resolve() };
    await new CreateProduct(kit.db, new DrizzleProductRepository(kit.db), undefined, undefined, images).execute(a.tenant.id, {
      sku: 'X-1',
      name: 'Produto',
      retailPriceCents: 100,
      imageUrls: [`${base}/${productKey}`, 'https://cdn.example.com/other.png'],
    });
    await new UpdateStore(kit.db, new DrizzleStoreRepository(kit.db), images).execute(b.tenant.id, b.store.id, {
      logoUrl: `${base}/${logoKey}`,
      banners: [{ imageUrl: `${base}/${bannerKey}`, mobileImageUrl: `${base}/${mobileBannerKey}`, alt: 'Banner', link: '/perfumes' }],
    });

    const keys = await new DrizzleReferencedImageReader(kit.db).keys(storage);
    assert.ok(keys.has(productKey) && keys.has(logoKey), 'system scope sees every tenant');
    assert.ok(keys.has(bannerKey) && keys.has(mobileBannerKey), 'store banners are referenced too, so the sweep keeps them');
    assert.ok(![...keys].some((k) => k.includes('cdn.example.com')), 'URLs that are not ours are not keys');
    // without the system flag the runtime role still cannot read another tenant's products
    const asA = await kit.db.run(a.tenant.id, async () => (await kit.db.tx.select().from(schema.products)).length);
    assert.equal(asA, 1);
  });
});
