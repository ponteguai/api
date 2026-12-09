import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import 'reflect-metadata';
import { Controller, Get, Module, UseGuards, type ExecutionContext } from '@nestjs/common';
import { APP_FILTER, NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { Request, Response } from 'express';
import { RATE_LIMIT_STORE, type RateLimitDecision, type RateLimitStore } from '../../application/rate-limit-store.port';
import { AllExceptionsFilter } from './all-exceptions.filter';
import { InMemoryRateLimitStore } from './in-memory-rate-limit-store';
import { CheckoutRateLimitGuard, PublicRateLimitGuard } from './rate-limit';
import { clientIpOf, parseClientIp, trustedFrontendMiddleware } from './trusted-frontend';

const TOKEN = 'f'.repeat(40);

class RecordingStore implements RateLimitStore {
  readonly keys: string[] = [];
  private readonly inner = new InMemoryRateLimitStore();
  consume(key: string, limit: number, windowMs: number): Promise<RateLimitDecision> {
    this.keys.push(key);
    return this.inner.consume(key, limit, windowMs);
  }
}

class DownStore implements RateLimitStore {
  consume(): Promise<RateLimitDecision> {
    return Promise.reject(new Error('redis down'));
  }
}

describe('parseClientIp', () => {
  it('accepts one IPv4 or IPv6 address and canonicalises it', () => {
    assert.equal(parseClientIp('203.0.113.5'), '203.0.113.5');
    assert.equal(parseClientIp('  203.0.113.5 '), '203.0.113.5');
    assert.equal(parseClientIp('2001:DB8:0:0:0:0:0:1'), '2001:db8::1');
    assert.equal(parseClientIp('[2001:db8::1]'), '2001:db8::1');
    assert.equal(parseClientIp('::ffff:203.0.113.5'), '203.0.113.5', 'an IPv4-mapped address counts as the IPv4 one');
    assert.equal(parseClientIp('::1'), '::1');
  });

  it('rejects everything else', () => {
    for (const bad of ['', 'localhost', '999.1.1.1', '1.2.3', '1.2.3.4, 5.6.7.8', '1.2.3.4:80', 'fe80::1%eth0', '<script>', `${'1'.repeat(50)}`, undefined, null, 42, ['1.2.3.4']]) {
      assert.equal(parseClientIp(bad), null, String(bad));
    }
  });

  it('clientIpOf prefers the verified address and falls back to the connection', () => {
    assert.equal(clientIpOf({ ip: '10.0.0.1' }), '10.0.0.1');
    assert.equal(clientIpOf({ ip: undefined }), 'unknown');
    assert.equal(clientIpOf(Object.assign({ ip: '10.0.0.1' }, { trustedClientIp: '203.0.113.5' })), '203.0.113.5');
  });
});

describe('trusted frontend rate limiting over HTTP', () => {
  @Controller('public')
  class PublicController {
    @Get('read')
    @UseGuards(PublicRateLimitGuard)
    read() {
      return { ok: true };
    }

    @Get('pay')
    @UseGuards(CheckoutRateLimitGuard)
    pay() {
      return { ok: true };
    }
  }

  // Same guards, but mounted where the middleware is not
  @Controller('dashboard')
  class OtherController {
    @Get('read')
    @UseGuards(PublicRateLimitGuard)
    read() {
      return { ok: true };
    }
  }

  const apps: NestExpressApplication[] = [];
  after(async () => {
    for (const app of apps) await app.close();
  });

  async function boot(store: RateLimitStore, token: string | null = TOKEN, frontendLimit = 6000) {
    @Module({
      controllers: [PublicController, OtherController],
      providers: [{ provide: RATE_LIMIT_STORE, useValue: store }, { provide: APP_FILTER, useClass: AllExceptionsFilter }, PublicRateLimitGuard, CheckoutRateLimitGuard],
    })
    class TestModule {}
    const app = await NestFactory.create<NestExpressApplication>(TestModule, { logger: false });
    if (token) app.use('/public', trustedFrontendMiddleware(token, frontendLimit));
    await app.listen(0, '127.0.0.1');
    apps.push(app);
    return (await app.getUrl()).replace('[::1]', '127.0.0.1');
  }

  const call = (base: string, path: string, headers: Record<string, string> = {}) => fetch(`${base}${path}`, { headers }).then((response) => response.status);
  const trusted = (ip: string) => ({ 'x-frontend-token': TOKEN, 'x-client-ip': ip });

  it('counts each visitor separately when the token matches, whatever shared IP the call comes from', async () => {
    const base = await boot(new InMemoryRateLimitStore());
    const visitorA: number[] = [];
    for (let i = 0; i < 11; i++) visitorA.push(await call(base, '/public/pay', trusted('203.0.113.5')));
    assert.equal(visitorA.filter((status) => status === 200).length, 10);
    assert.equal(visitorA[10], 429);
    assert.equal(await call(base, '/public/pay', trusted('203.0.113.6')), 200, 'another visitor behind the same egress IP has their own allowance');
    assert.equal(await call(base, '/public/pay', trusted('2001:db8::1')), 200);
  });

  it('both limiters key on the same visitor address (IPv6 spellings and IPv4-mapped forms share it)', async () => {
    const store = new RecordingStore();
    const base = await boot(store);
    await call(base, '/public/read', trusted('203.0.113.5'));
    await call(base, '/public/pay', trusted('::ffff:203.0.113.5'));
    await call(base, '/public/read', trusted('2001:DB8:0:0:0:0:0:1'));
    await call(base, '/public/pay', trusted('2001:db8::1'));
    assert.deepEqual(store.keys, ['public:203.0.113.5', 'checkout:203.0.113.5', 'public:2001:db8::1', 'checkout:2001:db8::1']);
  });

  it('ignores the headers, without an error, when the token is missing or wrong (even with a valid IP)', async () => {
    const store = new RecordingStore();
    const base = await boot(store);
    const attempts: Record<string, string>[] = [
      { 'x-client-ip': '203.0.113.5' },
      { 'x-frontend-token': 'f'.repeat(39), 'x-client-ip': '203.0.113.5' },
      { 'x-frontend-token': 'g'.repeat(40), 'x-client-ip': '203.0.113.5' },
      { 'x-frontend-token': '', 'x-client-ip': '203.0.113.5' },
      { 'x-frontend-token': 'g'.repeat(40) },
    ];
    for (const headers of attempts) assert.equal(await call(base, '/public/read', headers), 200, JSON.stringify(headers));
    assert.equal(store.keys.length, attempts.length);
    assert.ok(store.keys.every((key) => /^public:(::ffff:)?127\.0\.0\.1$/.test(key)), store.keys.join(', '));

    // Rotating a forged X-Client-Ip does not evade the limit: every attempt is still counted against the real connection
    const forged: number[] = [];
    for (let i = 0; i < 11; i++) forged.push(await call(base, '/public/pay', { 'x-client-ip': `203.0.113.${i + 10}` }));
    assert.equal(forged.filter((status) => status === 429).length, 1);
    const wrongToken: number[] = [];
    for (let i = 0; i < 121; i++) wrongToken.push(await call(base, '/public/read', { 'x-frontend-token': 'g'.repeat(40) }));
    assert.equal(wrongToken[120], 429, 'a wrong token gets the plain per-IP allowance of 120');
  });

  it('puts a valid token without a (valid) visitor IP in the shared trusted-frontend bucket, not under the egress IP', async () => {
    const store = new RecordingStore();
    const base = await boot(store);
    const attempts: Record<string, string>[] = [
      { 'x-frontend-token': TOKEN },
      { 'x-frontend-token': TOKEN, 'x-client-ip': 'not-an-ip' },
      { 'x-frontend-token': TOKEN, 'x-client-ip': '203.0.113.5, 198.51.100.1' },
      { 'x-frontend-token': TOKEN, 'x-client-ip': '' },
    ];
    for (const headers of attempts) assert.equal(await call(base, '/public/read', headers), 200, JSON.stringify(headers));
    assert.deepEqual(store.keys, attempts.map(() => 'public-frontend:trusted-frontend'));
  });

  it('lets 6000 token-only requests per minute through where a plain IP is refused at 120, and refuses the 6001st', async () => {
    const guard = new PublicRateLimitGuard(new InMemoryRateLimitStore());
    const middleware = trustedFrontendMiddleware(TOKEN, 6000);
    // The real middleware prepares the request, then the real guard decides (no sockets: 6000 HTTP calls would starve other suites)
    const attempt = async (headers: Record<string, string>, ip = '10.9.8.7') => {
      const request = { ip, headers } as unknown as Request;
      middleware(request, {} as Response, () => undefined);
      const response = { setHeader: () => undefined };
      const context = { switchToHttp: () => ({ getRequest: () => request, getResponse: () => response }) } as unknown as ExecutionContext;
      return guard.canActivate(context).then(() => 200, (error: { getStatus?: () => number }) => error.getStatus?.() ?? 500);
    };

    const plain: number[] = [];
    for (let i = 0; i < 130; i++) plain.push(await attempt({}));
    assert.equal(plain.filter((status) => status === 429).length, 10, 'a plain IP is limited at 120');

    const frontend: number[] = [];
    for (let i = 0; i < 6000; i++) frontend.push(await attempt({ 'x-frontend-token': TOKEN }));
    assert.equal(frontend.filter((status) => status !== 200).length, 0, 'no 429 within the default allowance');
    assert.equal(await attempt({ 'x-frontend-token': TOKEN }), 429);

    assert.equal(await attempt(trusted('203.0.113.77')), 200, 'a visitor IP keeps the normal per-IP bucket, untouched by the shared one');
  });

  it('honours the configured allowance and shares the bucket between API instances through the store', async () => {
    const store = new InMemoryRateLimitStore();
    const one = await boot(store, TOKEN, 100);
    const two = await boot(store, TOKEN, 100);
    const statuses: number[] = [];
    for (let i = 0; i < 60; i++) statuses.push(await call(one, '/public/read', { 'x-frontend-token': TOKEN }));
    for (let i = 0; i < 60; i++) statuses.push(await call(two, '/public/read', { 'x-frontend-token': TOKEN }));
    assert.equal(statuses.filter((status) => status === 200).length, 100);
    assert.equal(statuses.filter((status) => status === 429).length, 20);
  });

  it('never gives the shared bucket to checkout: a token without an IP falls back to the socket-IP key and its normal limit', async () => {
    const store = new RecordingStore();
    const base = await boot(store);
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) statuses.push(await call(base, '/public/pay', { 'x-frontend-token': TOKEN }));
    assert.equal(statuses.filter((status) => status === 429).length, 1);
    assert.ok(store.keys.every((key) => /^checkout:(::ffff:)?127\.0\.0\.1$/.test(key)), store.keys.join(', '));
  });

  it('does nothing when no token is configured, and outside /public even with a valid token', async () => {
    const noToken = new RecordingStore();
    await call(await boot(noToken, null), '/public/read', trusted('203.0.113.5'));
    assert.ok(noToken.keys[0]!.endsWith('127.0.0.1'));

    const store = new RecordingStore();
    await call(await boot(store), '/dashboard/read', trusted('203.0.113.5'));
    assert.ok(store.keys[0]!.endsWith('127.0.0.1'), 'only /public honours the headers');
  });

  it('keeps each guard\'s failure policy: checkout still fails closed and reads fail open when the store is down', async () => {
    const base = await boot(new DownStore());
    assert.equal(await call(base, '/public/read', trusted('203.0.113.5')), 200);
    const refused = await fetch(`${base}/public/pay`, { headers: trusted('203.0.113.5') });
    assert.equal(refused.status, 503);
    assert.equal(refused.headers.get('retry-after'), '5');
  });
});
