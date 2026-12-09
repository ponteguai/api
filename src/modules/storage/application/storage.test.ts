import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { RateLimitStore } from '../../../shared/application/rate-limit-store.port';
import type { TenantTransactionRunner } from '../../../shared/application/tenant-transaction-runner.port';
import { NotFoundError, RateLimitedError, UnavailableError, ValidationError } from '../../../shared/domain/errors';
import { InMemoryRateLimitStore } from '../../../shared/infrastructure/http/in-memory-rate-limit-store';
import { RateLimiter } from '../../../shared/infrastructure/http/rate-limit';
import type { StoreRepository } from '../../tenancy/application/ports';
import { newStore } from '../../tenancy/domain/tenancy';
import { keyUnderBase, parseObjectKey } from '../domain/upload-policy';
import { StorageImageReferences } from './image-references';
import type { SignedUpload, StoragePort } from './ports';
import { CreateStoreUpload } from './use-cases';

const TENANT = '3f2c1d0e-8a7b-4c6d-9e5f-0a1b2c3d4e5f';
const OTHER_TENANT = '7a7a7a7a-1b1b-4c4c-8d8d-9e9e9e9e9e9e';
const STORE = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const UPLOAD_ID = '11111111-2222-4333-8444-555555555555';
const BASE = 'http://localhost:3001/v1/dev-uploads';

class FakeStorage implements StoragePort {
  readonly provider = 'local' as const;
  readonly objects = new Set<string>();
  signed: string[] = [];
  existsFails = false;
  createSignedUpload({ key, contentType }: { key: string; contentType: string; maxBytes: number }): Promise<SignedUpload> {
    this.signed.push(key);
    return Promise.resolve({ uploadUrl: `${BASE}/${key}?sig=x`, method: 'PUT', headers: { 'Content-Type': contentType }, expiresAt: new Date('2026-01-01T00:10:00Z') });
  }
  publicUrl(key: string) {
    return `${BASE}/${key}`;
  }
  keyFromPublicUrl(url: string) {
    return keyUnderBase(url, BASE);
  }
  delete(key: string) {
    this.objects.delete(key);
    return Promise.resolve();
  }
  exists(key: string) {
    return this.existsFails ? Promise.reject(new Error('boom')) : Promise.resolve(this.objects.has(key));
  }
}

const runner: TenantTransactionRunner = {
  run: (_tenantId, work) => work(),
  runAsUser: (_userId, work) => work(),
  runAsSystem: (work) => work(),
};

const store = newStore({ id: STORE, tenantId: TENANT, name: 'Loja', slug: 'loja-teste' }, new Date());
const stores = (found = true): StoreRepository =>
  ({ findById: (id: string) => Promise.resolve(found && id === STORE ? store : null) }) as unknown as StoreRepository;

const limiter = (limit = 100, backing: RateLimitStore = new InMemoryRateLimitStore(), mode: 'open' | 'closed' = 'open') =>
  new RateLimiter(backing, { name: 'uploads', limit, windowMs: 60_000, onStoreError: mode, logger: { error: () => undefined } });

const request = { contentType: 'image/png', sizeBytes: 1_000, purpose: 'product' };

describe('CreateStoreUpload', () => {
  const make = (overrides: { storage?: StoragePort | null; found?: boolean; limit?: ReturnType<typeof limiter> } = {}) => {
    const storage = overrides.storage === undefined ? new FakeStorage() : overrides.storage;
    return { storage, useCase: new CreateStoreUpload(runner, stores(overrides.found ?? true), storage, overrides.limit ?? limiter(), 5_000_000, () => UPLOAD_ID) };
  };

  it('returns a ticket with a tenant/store-scoped random key, the public URL and the size cap', async () => {
    const { useCase, storage } = make();
    const ticket = await useCase.execute(TENANT, STORE, request);
    const key = `${TENANT}/${STORE}/product/${UPLOAD_ID}.png`;
    assert.deepEqual(ticket, {
      uploadUrl: `${BASE}/${key}?sig=x`,
      method: 'PUT',
      headers: { 'Content-Type': 'image/png' },
      publicUrl: `${BASE}/${key}`,
      expiresAt: '2026-01-01T00:10:00.000Z',
      maxBytes: 5_000_000,
    });
    assert.deepEqual((storage as FakeStorage).signed, [key]);
    assert.deepEqual(parseObjectKey(key)?.tenantId, TENANT);
  });

  it('validates before touching the allowance, the store or the storage', async () => {
    const counting = new InMemoryRateLimitStore();
    const { useCase, storage } = make({ limit: limiter(1, counting) });
    for (const bad of [{ ...request, contentType: 'image/svg+xml' }, { ...request, sizeBytes: 5_000_001 }, { ...request, purpose: 'avatar' }]) {
      await assert.rejects(useCase.execute(TENANT, STORE, bad), ValidationError);
    }
    await assert.rejects(useCase.execute(TENANT, 'not-a-uuid', request), ValidationError);
    assert.deepEqual((storage as FakeStorage).signed, []);
    await useCase.execute(TENANT, STORE, request); // the single allowance was not burned by the bad requests
  });

  it('is 404 for a store of another tenant (the repository only sees the caller\'s tenant)', async () => {
    await assert.rejects(make({ found: false }).useCase.execute(OTHER_TENANT, STORE, request), NotFoundError);
  });

  it('limits tickets per store, with a Retry-After', async () => {
    const { useCase } = make({ limit: limiter(2) });
    await useCase.execute(TENANT, STORE, request);
    await useCase.execute(TENANT, STORE, request);
    await assert.rejects(useCase.execute(TENANT, STORE, request), (error: unknown) => error instanceof RateLimitedError && error.retryAfterSeconds >= 1);
  });

  it('keeps one allowance per store', async () => {
    const shared = new InMemoryRateLimitStore();
    const { useCase } = make({ limit: limiter(1, shared) });
    await useCase.execute(TENANT, STORE, request);
    await assert.rejects(useCase.execute(TENANT, STORE, request), RateLimitedError);
    const otherStore = '8b8b8b8b-2c2c-4d4d-8e8e-0f0f0f0f0f0f';
    const elsewhere = new CreateStoreUpload(
      runner,
      { findById: () => Promise.resolve({ ...store, id: otherStore }) } as unknown as StoreRepository,
      new FakeStorage(),
      limiter(1, shared),
      5_000_000,
    );
    await elsewhere.execute(TENANT, otherStore, request);
  });

  it('fails closed with 503 when the limiter is set to closed and its store is down', async () => {
    const broken: RateLimitStore = { consume: () => Promise.reject(new Error('redis down')) };
    await assert.rejects(make({ limit: limiter(5, broken, 'closed') }).useCase.execute(TENANT, STORE, request), UnavailableError);
    await make({ limit: limiter(5, broken, 'open') }).useCase.execute(TENANT, STORE, request); // fail open keeps uploads working
  });

  it('answers 503 when no storage is configured', async () => {
    await assert.rejects(make({ storage: null }).useCase.execute(TENANT, STORE, request), UnavailableError);
  });
});

describe('StorageImageReferences', () => {
  const mine = `${TENANT}/${STORE}/product/${UPLOAD_ID}.png`;
  const theirs = `${OTHER_TENANT}/${STORE}/product/${UPLOAD_ID}.png`;
  const make = () => {
    const storage = new FakeStorage();
    storage.objects.add(mine);
    storage.objects.add(theirs);
    return { storage, images: new StorageImageReferences(storage) };
  };

  it('recognizes URLs under our storage, even when they are not valid objects', () => {
    const { images } = make();
    assert.ok(images.owns(`${BASE}/${mine}`));
    assert.ok(images.owns(`${BASE}/garbage`));
    assert.ok(!images.owns('https://cdn.example.com/a.png'));
    assert.ok(!new StorageImageReferences(null).owns(`${BASE}/${mine}`));
  });

  it('accepts the tenant\'s own uploaded images and any URL that is not ours', async () => {
    const { images } = make();
    await images.assertUsable(TENANT, [`${BASE}/${mine}`, 'https://cdn.example.com/a.png']);
    await new StorageImageReferences(null).assertUsable(TENANT, [`${BASE}/${theirs}`]);
  });

  it('refuses another tenant\'s image without saying whose it is', async () => {
    const { images } = make();
    await assert.rejects(images.assertUsable(TENANT, [`${BASE}/${theirs}`]), (error: Error) => {
      assert.ok(error instanceof ValidationError);
      assert.ok(!error.message.includes(OTHER_TENANT));
      return true;
    });
  });

  it('refuses traversal, odd shapes, queries and fragments under our base', async () => {
    const { images } = make();
    for (const url of [
      `${BASE}/${TENANT}/../${OTHER_TENANT}/${STORE}/product/${UPLOAD_ID}.png`,
      `${BASE}/${TENANT}/${STORE}/product/${UPLOAD_ID}.svg`,
      `${BASE}/${TENANT}/${STORE}/product/${UPLOAD_ID}.png?x=1`,
      `${BASE}/${TENANT}/${STORE}/product/${UPLOAD_ID}.png#frag`,
      `${BASE}/${TENANT}`,
    ]) {
      await assert.rejects(images.assertUsable(TENANT, [url]), ValidationError, url);
    }
  });

  it('requires the object to exist, and reports an unreachable storage as 503', async () => {
    const { images, storage } = make();
    storage.objects.delete(mine);
    await assert.rejects(images.assertUsable(TENANT, [`${BASE}/${mine}`]), /not uploaded/);
    storage.existsFails = true;
    await assert.rejects(images.assertUsable(TENANT, [`${BASE}/${mine}`]), UnavailableError);
  });
});
