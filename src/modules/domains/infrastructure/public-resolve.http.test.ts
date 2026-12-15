import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { APP_FILTER, NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { RATE_LIMIT_STORE } from '../../../shared/application/rate-limit-store.port';
import { AllExceptionsFilter } from '../../../shared/infrastructure/http/all-exceptions.filter';
import { InMemoryRateLimitStore } from '../../../shared/infrastructure/http/in-memory-rate-limit-store';
import { PublicRateLimitGuard } from '../../../shared/infrastructure/http/rate-limit';
import type { ResolvedStore, StorefrontDirectory } from '../application/ports';
import { ResolveStorefront } from '../application/use-cases';
import { PublicStorefrontController, RESOLVE_FOUND_CACHE, RESOLVE_MISSING_CACHE } from './domains.controllers';

const runner = {
  run: <T>(_t: string, work: () => Promise<T>) => work(),
  runAsUser: <T>(_u: string, work: () => Promise<T>) => work(),
  runAsSystem: <T>(work: () => Promise<T>) => work(),
};
const SETTINGS = { description: null, logoUrl: null, primaryColor: null, contactEmail: null, contactPhone: null, externalFrontendUrl: null, allowedOrigins: [] as string[], notifyBuyersOnShipment: true, notifyBuyersOnRefund: true, notifyBuyersWhatsappOnOrder: false, notifyBuyersWhatsappOnShipment: false, notifyBuyersWhatsappOnRefund: false, notifyBuyersWhatsappOnUnpaid: false, handoffAlertPhone: null, notifyBuyersReviewEmail: true, notifyBuyersReviewWhatsapp: false, banners: [] };
const store = (slug: string): ResolvedStore => ({ tenantId: 't1', storeId: `s-${slug}`, slug, name: slug, status: 'active', customHostname: null, settings: SETTINGS });
const directory: StorefrontDirectory = {
  findByHostname: async (hostname) => (hostname === 'loja.cliente.com.br' ? store('loja-x') : null),
  findBySlug: async (slug) => (slug === 'loja-x' ? { ...store(slug), matchedSlug: slug } : null),
  findByAllowedOrigin: async () => null,
};

describe('GET /public/resolve', () => {
  const apps: NestExpressApplication[] = [];
  after(async () => {
    for (const app of apps) await app.close();
  });

  async function boot(): Promise<string> {
    @Module({
      controllers: [PublicStorefrontController],
      providers: [
        { provide: RATE_LIMIT_STORE, useValue: new InMemoryRateLimitStore() },
        { provide: APP_FILTER, useClass: AllExceptionsFilter },
        { provide: ResolveStorefront, useValue: new ResolveStorefront(runner, directory, 'plat.com') },
        PublicRateLimitGuard,
      ],
    })
    class TestModule {}
    const app = await NestFactory.create<NestExpressApplication>(TestModule, { logger: false });
    await app.listen(0, '127.0.0.1');
    apps.push(app);
    return (await app.getUrl()).replace('[::1]', '127.0.0.1');
  }

  it('is advisory-cacheable for a CDN when the store is found (by host or by slug), and never across hosts', async () => {
    const base = await boot();
    const byHost = await fetch(`${base}/public/resolve?host=loja.cliente.com.br`);
    assert.equal(byHost.status, 200);
    assert.equal(byHost.headers.get('cache-control'), 'public, max-age=0, s-maxage=30, stale-while-revalidate=30');
    assert.equal(RESOLVE_FOUND_CACHE, byHost.headers.get('cache-control'));
    assert.equal(((await byHost.json()) as { slug: string }).slug, 'loja-x');

    const bySlug = await fetch(`${base}/public/resolve?host=plat.com&slug=loja-x`);
    assert.equal(bySlug.headers.get('cache-control'), RESOLVE_FOUND_CACHE);

    // The answer depends on the query only (a cache key that includes the URL includes the host): two hosts, two answers
    const other = await fetch(`${base}/public/resolve?host=outra.cliente.com.br`);
    assert.equal(other.status, 404);
  });

  it('uses a short s-maxage for a miss so a newly activated domain shows up quickly', async () => {
    const base = await boot();
    const missing = await fetch(`${base}/public/resolve?host=outra.cliente.com.br`);
    assert.equal(missing.status, 404);
    assert.equal(missing.headers.get('cache-control'), 'max-age=0, s-maxage=10');
    assert.equal(RESOLVE_MISSING_CACHE, 'max-age=0, s-maxage=10');
    assert.equal(((await missing.json()) as { error: { code: string } }).error.code, 'not_found');
  });

  it('sends no cache directive for a malformed request', async () => {
    const base = await boot();
    const bad = await fetch(`${base}/public/resolve?host=${'x'.repeat(400)}`);
    assert.equal(bad.status, 400);
    assert.equal(bad.headers.get('cache-control'), null);
  });
});
