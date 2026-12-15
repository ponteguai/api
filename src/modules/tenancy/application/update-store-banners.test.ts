import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ImageReferences } from '../../../shared/application/image-references.port';
import { ValidationError } from '../../../shared/domain/errors';
import { newStore, type Store } from '../domain/tenancy';
import type { StoreRepository } from './ports';
import { UpdateStore } from './use-cases';

const TENANT = '00000000-0000-4000-8000-000000000001';
const STORE = '00000000-0000-4000-8000-000000000002';
const OWN = 'http://localhost:3001/v1/dev-uploads';
const runner = {
  run: <T>(_t: string, work: () => Promise<T>) => work(),
  runAsUser: <T>(_u: string, work: () => Promise<T>) => work(),
  runAsSystem: <T>(work: () => Promise<T>) => work(),
};

function setup() {
  let current: Store = newStore({ id: STORE, tenantId: TENANT, name: 'Loja', slug: 'loja' }, new Date(0));
  const checked: string[][] = [];
  const images: ImageReferences = {
    owns: (url) => url.startsWith(OWN),
    assertUsable: (_tenantId, urls) => {
      checked.push([...urls]);
      return Promise.resolve();
    },
  };
  const repo = {
    findById: () => Promise.resolve(current),
    update: (store: Store) => {
      current = store;
      return Promise.resolve();
    },
    paymentsModes: () => Promise.resolve(new Map()),
    hasDomains: () => Promise.resolve(false),
  } as unknown as StoreRepository;
  return { update: new UpdateStore(runner, repo, images), stored: () => current, checked };
}

const banner = (imageUrl: string, extra: object = {}) => ({ imageUrl, alt: 'Banner', ...extra });

describe('UpdateStore: home banners', () => {
  it('saves the list with generated ids, and keeps the ids when the owner sends them back', async () => {
    const { update, stored } = setup();
    const saved = await update.execute(TENANT, STORE, { banners: [banner('https://cdn.example.com/a.jpg', { link: '/perfumes', ctaLabel: 'Ver' }), banner('https://cdn.example.com/b.jpg')] });
    assert.equal(saved.banners.length, 2);
    assert.notEqual(saved.banners[0]!.id, saved.banners[1]!.id);

    const reordered = await update.execute(TENANT, STORE, { banners: [...saved.banners].reverse() });
    assert.deepEqual(reordered.banners.map((item) => item.id), [saved.banners[1]!.id, saved.banners[0]!.id]);
    assert.equal(stored().banners.length, 2);
  });

  it('asks the storage about our own pictures that are new, and only those', async () => {
    const { update, checked } = setup();
    const first = `${OWN}/${TENANT}/${STORE}/banner/11111111-1111-4111-8111-111111111111.jpg`;
    const mobile = `${OWN}/${TENANT}/${STORE}/banner/22222222-2222-4222-8222-222222222222.jpg`;
    const saved = await update.execute(TENANT, STORE, { banners: [banner(first, { mobileImageUrl: mobile })] });
    assert.deepEqual(checked, [[first, mobile]]);

    await update.execute(TENANT, STORE, { banners: [{ ...saved.banners[0]!, title: 'Novo título' }] });
    assert.equal(checked.length, 1, 'pictures already on the store are not asked again');

    const another = `${OWN}/${TENANT}/${STORE}/banner/33333333-3333-4333-8333-333333333333.jpg`;
    await update.execute(TENANT, STORE, { banners: [banner(another)] });
    assert.deepEqual(checked[1], [another]);
  });

  it('refuses an invalid list without changing the store, and clears it with an empty list', async () => {
    const { update, stored } = setup();
    await update.execute(TENANT, STORE, { banners: [banner('https://cdn.example.com/a.jpg')] });
    await assert.rejects(update.execute(TENANT, STORE, { banners: [banner('https://cdn.example.com/a.jpg', { link: 'javascript:alert(1)' })] }), ValidationError);
    assert.equal(stored().banners.length, 1);
    assert.deepEqual((await update.execute(TENANT, STORE, { banners: [] })).banners, []);
  });
});
