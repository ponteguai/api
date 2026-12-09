import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import 'reflect-metadata';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { AllExceptionsFilter } from '../../../shared/infrastructure/http/all-exceptions.filter';
import { RateLimitedError } from '../../../shared/domain/errors';
import { STORAGE_PORT, type StoragePort } from '../application/ports';
import { LocalStorage } from './local-storage';
import { LocalUploadsController } from './storage.controllers';

const TENANT = '3f2c1d0e-8a7b-4c6d-9e5f-0a1b2c3d4e5f';
const STORE = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const KEY = `${TENANT}/${STORE}/product/11111111-2222-4333-8444-555555555555.png`;
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(100, 1)]);

async function boot(storage: StoragePort | null) {
  const module = await Test.createTestingModule({ controllers: [LocalUploadsController], providers: [{ provide: STORAGE_PORT, useValue: storage }] }).compile();
  const app = module.createNestApplication<NestExpressApplication>();
  app.useGlobalFilters(new AllExceptionsFilter());
  await app.listen(0);
  return { app, base: (await app.getUrl()).replace('[::1]', 'localhost') };
}

describe('development upload endpoints', () => {
  let directory: string;
  let local: LocalStorage;
  let clock = new Date('2026-01-01T00:00:00Z');
  let app: NestExpressApplication;
  let base: string;

  before(async () => {
    directory = await mkdtemp(path.join(process.cwd(), '.test-uploads-'));
    local = new LocalStorage({ directory, publicBaseUrl: 'http://localhost:3001/v1/dev-uploads', secret: Buffer.alloc(32, 3), now: () => clock });
    ({ app, base } = await boot(local));
  });
  after(async () => {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  });

  const ticket = async (key = KEY, contentType = 'image/png', maxBytes = 1_000) => {
    const signed = await local.createSignedUpload({ key, contentType, maxBytes });
    return { url: `${base}/dev-uploads/${key}${new URL(signed.uploadUrl).search}`, headers: signed.headers };
  };
  const put = (url: string, headers: Record<string, string>, body: Buffer) => fetch(url, { method: 'PUT', headers, body });

  it('accepts the signed upload and then serves the file safely', async () => {
    const { url, headers } = await ticket();
    const uploaded = await put(url, headers, PNG);
    assert.equal(uploaded.status, 204);
    assert.equal(uploaded.headers.get('access-control-allow-origin'), '*');

    const served = await fetch(`${base}/dev-uploads/${KEY}`);
    assert.equal(served.status, 200);
    assert.equal(served.headers.get('content-type'), 'image/png');
    assert.equal(served.headers.get('x-content-type-options'), 'nosniff');
    assert.match(served.headers.get('content-security-policy') ?? '', /default-src 'none'/);
    assert.deepEqual(Buffer.from(await served.arrayBuffer()), PNG);
    assert.equal(await local.exists(KEY), true);
  });

  it('answers the browser\'s preflight for the upload', async () => {
    const response = await fetch(`${base}/dev-uploads/${KEY}`, { method: 'OPTIONS', headers: { origin: 'http://localhost:3000', 'access-control-request-method': 'PUT' } });
    assert.equal(response.status, 204);
    assert.match(response.headers.get('access-control-allow-methods') ?? '', /PUT/);
    assert.match(response.headers.get('access-control-allow-headers') ?? '', /Content-Type/);
  });

  it('refuses a tampered, mismatched or expired grant', async () => {
    const { url, headers } = await ticket();
    assert.equal((await put(url.replace(/sig=[0-9a-f]+/, `sig=${'0'.repeat(64)}`), headers, PNG)).status, 401);
    assert.equal((await put(url, { 'Content-Type': 'image/jpeg' }, PNG)).status, 401, 'the declared type is part of the signature');
    assert.equal((await put(url.replace(/maxBytes=\d+/, 'maxBytes=99999999'), headers, PNG)).status, 401, 'so is the size cap');
    assert.equal((await put(`${base}/dev-uploads/${KEY.replace('product', 'logo')}${new URL(url).search}`, headers, PNG)).status, 401, 'and the key');
    assert.equal((await put(`${base}/dev-uploads/${KEY}`, headers, PNG)).status, 400, 'no grant at all');
    clock = new Date('2026-01-01T00:11:00Z');
    assert.equal((await put(url, headers, PNG)).status, 401, 'expired after ten minutes');
    clock = new Date('2026-01-01T00:00:00Z');
  });

  it('refuses oversized files and bytes that are not the declared image type', async () => {
    const other = KEY.replace('11111111', '22222222');
    const { url, headers } = await ticket(other, 'image/png', 200);
    assert.equal((await put(url, headers, Buffer.concat([PNG, Buffer.alloc(500)]))).status, 400, 'over the signed size cap');
    assert.equal((await put(url, headers, Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'))).status, 400, 'markup labelled as png');
    assert.equal((await put(url, headers, Buffer.alloc(0))).status, 400, 'empty');
    assert.equal(await local.exists(other), false, 'nothing was stored');
  });

  it('cannot be used to read or write outside the uploads folder, or for keys we would never generate', async () => {
    for (const bad of ['..%2F..%2Fpackage.json', `${TENANT}/${STORE}/product/..%2F..%2F..%2Fx.png`, 'whatever.png', `${TENANT}/${STORE}/product/x.html`]) {
      assert.equal((await fetch(`${base}/dev-uploads/${bad}`)).status, 404, bad);
    }
    assert.equal((await fetch(`${base}/dev-uploads/${KEY.replace('11111111', '33333333')}`)).status, 404, 'unknown file');
  });

  it('is invisible (404 everywhere) when the active storage is not the local one', async () => {
    const other = { provider: 'supabase' } as unknown as StoragePort;
    const { app: remote, base: remoteBase } = await boot(other);
    try {
      assert.equal((await fetch(`${remoteBase}/dev-uploads/${KEY}`)).status, 404);
      assert.equal((await fetch(`${remoteBase}/dev-uploads/${KEY}`, { method: 'PUT', body: PNG })).status, 404);
      assert.equal((await fetch(`${remoteBase}/dev-uploads/${KEY}`, { method: 'OPTIONS' })).status, 404);
    } finally {
      await remote.close();
    }
    const { app: none, base: noneBase } = await boot(null);
    try {
      assert.equal((await fetch(`${noneBase}/dev-uploads/${KEY}`)).status, 404);
    } finally {
      await none.close();
    }
  });
});

describe('rate limited errors', () => {
  it('map to 429 with a Retry-After header', async () => {
    const { Controller, Get } = await import('@nestjs/common');
    @Controller('limited')
    class Limited {
      @Get()
      get() {
        throw new RateLimitedError('slow down', 12.2);
      }
    }
    const module = await Test.createTestingModule({ controllers: [Limited] }).compile();
    const app = module.createNestApplication<NestExpressApplication>();
    app.useGlobalFilters(new AllExceptionsFilter());
    await app.listen(0);
    try {
      const response = await fetch(`${(await app.getUrl()).replace('[::1]', 'localhost')}/limited`);
      assert.equal(response.status, 429);
      assert.equal(response.headers.get('retry-after'), '13');
      assert.equal(((await response.json()) as { error: { code: string } }).error.code, 'rate_limited');
    } finally {
      await app.close();
    }
  });
});
