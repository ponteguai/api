import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import 'reflect-metadata';
import { All, Controller, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { ResolvePublicCors } from '../application/cors-use-cases';
import type { ResolvedStore, StorefrontDirectory } from '../application/ports';
import { InMemoryRateLimitStore } from '../../../shared/infrastructure/http/in-memory-rate-limit-store';
import { RateLimiter } from '../../../shared/infrastructure/http/rate-limit';
import { publicCorsMiddleware, slugOfPublicPath } from './public-cors';

const runner = {
  run: <T>(_t: string, work: () => Promise<T>) => work(),
  runAsUser: <T>(_u: string, work: () => Promise<T>) => work(),
  runAsSystem: <T>(work: () => Promise<T>) => work(),
};

const SETTINGS = { description: null, logoUrl: null, primaryColor: null, contactEmail: null, contactPhone: null, externalFrontendUrl: null, allowedOrigins: [] as string[], notifyBuyersOnShipment: true, notifyBuyersOnRefund: true, notifyBuyersWhatsappOnOrder: false, notifyBuyersWhatsappOnShipment: false, notifyBuyersWhatsappOnRefund: false, notifyBuyersWhatsappOnUnpaid: false, handoffAlertPhone: null, notifyBuyersReviewEmail: true, notifyBuyersReviewWhatsapp: false, banners: [] };
const STORE: ResolvedStore = { tenantId: 't1', storeId: 's1', slug: 'loja-x', name: 'Loja X', status: 'active', customHostname: 'loja.cliente.com.br', settings: { ...SETTINGS, externalFrontendUrl: 'https://vitrine.vercel.app', allowedOrigins: ['https://extra.example.com'] } };
const OTHER: ResolvedStore = { tenantId: 't2', storeId: 's2', slug: 'outra', name: 'Outra', status: 'active', customHostname: null, settings: SETTINGS };
const SUSPENDED: ResolvedStore = { tenantId: 't3', storeId: 's3', slug: 'parada', name: 'Parada', status: 'suspended', customHostname: null, settings: SETTINGS };

class FakeDirectory implements StorefrontDirectory {
  lookups = 0;
  hostnames = new Map<string, ResolvedStore>([
    ['loja.cliente.com.br', STORE],
    ['segunda.cliente.com.br', STORE], // a second active domain of the same store
    ['outra.com.br', OTHER],
  ]);
  async findByAllowedOrigin(origin: string) {
    this.lookups += 1;
    return [STORE, OTHER, SUSPENDED].find((candidate) => candidate.settings.externalFrontendUrl === origin || candidate.settings.allowedOrigins.includes(origin)) ?? null;
  }
  async findByHostname(hostname: string) {
    this.lookups += 1;
    const store = this.hostnames.get(hostname);
    return store ? { ...store, customHostname: hostname } : null;
  }
  async findBySlug(slug: string) {
    this.lookups += 1;
    const store = [STORE, OTHER, SUSPENDED].find((candidate) => candidate.slug === slug);
    return store ? { ...store, matchedSlug: slug } : null;
  }
}

describe('ResolvePublicCors', () => {
  const build = (directory = new FakeDirectory(), platform: string | null = 'plat.com', now = () => 0) => ({
    directory,
    cors: new ResolvePublicCors(runner, directory, platform, 30_000, now),
  });

  it('allows the places a store lives, for that store only', async () => {
    const { cors } = build();
    assert.equal(await cors.allowedOrigin('https://loja.cliente.com.br', 'loja-x'), 'https://loja.cliente.com.br');
    assert.equal(await cors.allowedOrigin('https://segunda.cliente.com.br', 'loja-x'), 'https://segunda.cliente.com.br', 'any active domain of the store');
    assert.equal(await cors.allowedOrigin('https://plat.com', 'loja-x'), 'https://plat.com');
    assert.equal(await cors.allowedOrigin('https://www.plat.com', 'loja-x'), 'https://www.plat.com');

    assert.equal(await cors.allowedOrigin('https://loja-x.plat.com', 'loja-x'), null, 'platform subdomains are not store addresses');
    assert.equal(await cors.allowedOrigin('https://outra.com.br', 'loja-x'), null, "another store's domain");
    assert.equal(await cors.allowedOrigin('https://outra.plat.com', 'loja-x'), null);
    assert.equal(await cors.allowedOrigin('https://evil.com', 'loja-x'), null);
  });

  it('allows the developer machine (loopback) without touching the database', async () => {
    const { cors, directory } = build();
    assert.equal(await cors.allowedOrigin('http://localhost:5173', 'loja-x'), 'http://localhost:5173');
    assert.equal(await cors.allowedOrigin('http://127.0.0.1:3000', 'nao-existe'), 'http://127.0.0.1:3000');
    assert.equal(directory.lookups, 0);
  });

  it('denies unknown, malformed and suspended stores, and bad origins', async () => {
    const { cors } = build();
    assert.equal(await cors.allowedOrigin('https://plat.com', 'nao-existe'), null);
    assert.equal(await cors.allowedOrigin('https://plat.com', 'parada'), null);
    assert.equal(await cors.allowedOrigin('https://plat.com', '../etc'), null);
    assert.equal(await cors.allowedOrigin('null', 'loja-x'), null);
    assert.equal(await cors.allowedOrigin(undefined, 'loja-x'), null);
  });

  it('without a slug (order tracking) accepts any store address', async () => {
    const { cors } = build();
    assert.equal(await cors.allowedOrigin('https://plat.com'), 'https://plat.com');
    assert.equal(await cors.allowedOrigin('https://www.plat.com'), 'https://www.plat.com');
    assert.equal(await cors.allowedOrigin('https://outra.com.br'), 'https://outra.com.br');
    assert.equal(await cors.allowedOrigin('https://loja-x.plat.com'), null, 'a store slug under the platform domain is not an address');
    assert.equal(await cors.allowedOrigin('https://nao-existe.plat.com'), null);
    assert.equal(await cors.allowedOrigin('https://a.b.plat.com'), null);
    assert.equal(await cors.allowedOrigin('https://evil.com'), null);
  });

  it('caches lookups, positive and negative, until the ttl expires', async () => {
    let clock = 0;
    const { cors, directory } = build(new FakeDirectory(), 'plat.com', () => clock);
    for (let i = 0; i < 5; i += 1) await cors.allowedOrigin('https://evil.com', 'loja-x');
    for (let i = 0; i < 5; i += 1) await cors.allowedOrigin('https://x.com', 'nao-existe');
    assert.equal(directory.lookups, 3, 'one store lookup, one for the unknown store, one host lookup');
    clock = 31_000;
    await cors.allowedOrigin('https://evil.com', 'loja-x');
    assert.equal(directory.lookups, 5);
  });

  it('picks up a newly verified domain once the cache expires', async () => {
    let clock = 0;
    const { cors, directory } = build(new FakeDirectory(), 'plat.com', () => clock);
    assert.equal(await cors.allowedOrigin('https://nova.cliente.com.br', 'loja-x'), null);
    directory.hostnames.set('nova.cliente.com.br', STORE);
    clock = 31_000;
    assert.equal(await cors.allowedOrigin('https://nova.cliente.com.br', 'loja-x'), 'https://nova.cliente.com.br');
  });

  it('allows the main address and the "also allowed" origins of the store owner, for that store only', async () => {
    const { cors } = build();
    assert.equal(await cors.allowedOrigin('https://vitrine.vercel.app', 'loja-x'), 'https://vitrine.vercel.app');
    assert.equal(await cors.allowedOrigin('https://extra.example.com', 'loja-x'), 'https://extra.example.com', 'an extra origin');
    assert.equal(await cors.allowedOrigin('https://extra.example.com'), 'https://extra.example.com');
    assert.equal(await cors.allowedOrigin('https://vitrine.vercel.app', 'outra'), null, 'listed for another store');
    assert.equal(await cors.allowedOrigin('https://vitrine.vercel.app:8443', 'loja-x'), null, 'the port is part of the origin');
    assert.equal(await cors.allowedOrigin('http://vitrine.vercel.app', 'loja-x'), null, 'so is the scheme');
    // routes without a slug (order tracking) find the store through the listed origin
    assert.equal(await cors.allowedOrigin('https://vitrine.vercel.app'), 'https://vitrine.vercel.app');
    assert.equal(await cors.allowedOrigin('https://nao-listada.vercel.app'), null);
  });

  it('works without a platform domain (development): only custom domains and loopback', async () => {
    const { cors } = build(new FakeDirectory(), null);
    assert.equal(await cors.allowedOrigin('https://loja.cliente.com.br', 'loja-x'), 'https://loja.cliente.com.br');
    assert.equal(await cors.allowedOrigin('https://plat.com', 'loja-x'), null);
  });
});

describe('slugOfPublicPath', () => {
  it('extracts the slug of store routes only', () => {
    assert.equal(slugOfPublicPath('/stores/loja-x/products'), 'loja-x');
    assert.equal(slugOfPublicPath('/stores/loja-x'), 'loja-x');
    assert.equal(slugOfPublicPath('/orders/abc'), null);
    assert.equal(slugOfPublicPath('/resolve'), null);
    assert.equal(slugOfPublicPath('/stores/%E0%A4%A'), null);
  });
});

describe('publicCorsMiddleware over HTTP', () => {
  let app: NestExpressApplication;
  let base: string;

  @Controller('public')
  class EchoController {
    @All('*path')
    echo() {
      return { ok: true };
    }
  }

  @Module({ controllers: [EchoController] })
  class EchoModule {}

  before(async () => {
    app = await NestFactory.create<NestExpressApplication>(EchoModule, { logger: false });
    app.use(
      '/public',
      publicCorsMiddleware(
        new ResolvePublicCors(runner, new FakeDirectory(), 'plat.com'),
        new RateLimiter(new InMemoryRateLimitStore(), { name: 'cors-preflight', limit: 5, windowMs: 60_000, onStoreError: 'open' }),
      ),
    );
    await app.listen(0, '127.0.0.1');
    base = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  });
  after(() => app.close());

  it('answers a preflight from an allowed origin with the allowed methods and headers', async () => {
    const response = await fetch(`${base}/public/stores/loja-x/checkout`, {
      method: 'OPTIONS',
      headers: { origin: 'https://loja.cliente.com.br', 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type,idempotency-key' },
    });
    assert.equal(response.status, 204);
    assert.equal(response.headers.get('access-control-allow-origin'), 'https://loja.cliente.com.br');
    assert.equal(response.headers.get('access-control-allow-methods'), 'GET, POST, OPTIONS');
    assert.match(response.headers.get('access-control-allow-headers') ?? '', /Idempotency-Key/);
    assert.match(response.headers.get('vary') ?? '', /Origin/);
    assert.equal(response.headers.get('access-control-allow-credentials'), null, 'never credentialed');
  });

  it('does not grant a foreign origin anything, and still serves the request', async () => {
    const preflight = await fetch(`${base}/public/stores/loja-x/products`, { method: 'OPTIONS', headers: { origin: 'https://evil.com' } });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), null);

    const get = await fetch(`${base}/public/stores/loja-x/products`, { headers: { origin: 'https://evil.com' } });
    assert.equal(get.status, 200);
    assert.equal(get.headers.get('access-control-allow-origin'), null);
  });

  it('adds the headers to real responses, and Vary even without an origin', async () => {
    const withOrigin = await fetch(`${base}/public/stores/loja-x/products`, { headers: { origin: 'http://localhost:5173' } });
    assert.equal(withOrigin.headers.get('access-control-allow-origin'), 'http://localhost:5173');
    assert.equal(withOrigin.headers.get('access-control-expose-headers'), 'Retry-After, X-Total-Count', 'scripts of another origin may read the total');
    const without = await fetch(`${base}/public/stores/loja-x/products`);
    assert.equal(without.headers.get('access-control-allow-origin'), null);
    assert.match(without.headers.get('vary') ?? '', /Origin/);
  });

  it('throttles origin lookups per client, answering preflights with 429', async () => {
    let last = 0;
    for (let i = 0; i < 8; i += 1) {
      last = (await fetch(`${base}/public/stores/loja-x/products`, { method: 'OPTIONS', headers: { origin: 'https://plat.com' } })).status;
    }
    assert.equal(last, 429);
  });
});
