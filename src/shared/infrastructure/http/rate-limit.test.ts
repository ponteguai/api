import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import 'reflect-metadata';
import { Controller, Get, Module, UseGuards } from '@nestjs/common';
import { APP_FILTER, NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import RedisMock from 'ioredis-mock';
import { RATE_LIMIT_STORE, type RateLimitDecision, type RateLimitStore } from '../../application/rate-limit-store.port';
import { RedisRateLimitStore, RateLimitStoreUnavailableError, type RedisScriptRunner } from '../redis/redis-rate-limit-store';
import { AllExceptionsFilter } from './all-exceptions.filter';
import { InMemoryRateLimitStore } from './in-memory-rate-limit-store';
import { CheckoutRateLimitGuard, PublicRateLimitGuard, RateLimiter } from './rate-limit';

describe('InMemoryRateLimitStore', () => {
  it('allows up to the limit per window and then blocks with a retry hint', async () => {
    let now = 1_000;
    const store = new InMemoryRateLimitStore(100, () => now);
    for (let i = 0; i < 3; i++) assert.equal((await store.consume('ip', 3, 60_000)).allowed, true);
    now = 10_000;
    const blocked = await store.consume('ip', 3, 60_000);
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.retryAfterSeconds, 51);
    assert.equal(blocked.count, 4);
  });

  it('tracks keys independently and starts a new window after it expires', async () => {
    let now = 0;
    const store = new InMemoryRateLimitStore(100, () => now);
    assert.equal((await store.consume('a', 1, 1_000)).allowed, true);
    now = 500;
    assert.equal((await store.consume('a', 1, 1_000)).allowed, false);
    assert.equal((await store.consume('b', 1, 1_000)).allowed, true);
    now = 1_000;
    assert.equal((await store.consume('a', 1, 1_000)).allowed, true);
  });

  it('keeps memory bounded when many distinct keys arrive', async () => {
    let now = 0;
    const store = new InMemoryRateLimitStore(100, () => now);
    for (let i = 0; i < 1_000; i++) {
      now = i;
      await store.consume(`ip-${i}`, 1, 60_000);
    }
    assert.ok((store as unknown as { windows: Map<string, unknown> }).windows.size <= 100);
  });
});

/** ioredis-mock evaluates the real Lua script, so this exercises the production script rather than a copy of it. */
describe('RedisRateLimitStore (Lua script on a Redis mock)', () => {
  const redis = new RedisMock();
  const runner = redis as unknown as RedisScriptRunner;

  it('counts atomically, blocks past the limit and reports the time left in the window', async () => {
    const store = new RedisRateLimitStore(runner, { keyPrefix: 't1:' });
    const results: RateLimitDecision[] = [];
    for (let i = 0; i < 4; i++) results.push(await store.consume('ip:1.2.3.4', 3, 60_000));
    assert.deepEqual(results.map((result) => result.allowed), [true, true, true, false]);
    assert.deepEqual(results.map((result) => result.count), [1, 2, 3, 4]);
    assert.ok(results[3]!.retryAfterSeconds >= 59 && results[3]!.retryAfterSeconds <= 60);
    assert.equal(results[0]!.retryAfterSeconds, 0);
  });

  it('sets the expiry with the first hit and never extends it afterwards', async () => {
    const store = new RedisRateLimitStore(runner, { keyPrefix: 't2:' });
    await store.consume('k', 5, 30_000);
    const first = await redis.pttl('t2:rl:k');
    assert.ok(first > 0 && first <= 30_000);
    await new Promise((resolve) => setTimeout(resolve, 30));
    await store.consume('k', 5, 30_000);
    assert.ok((await redis.pttl('t2:rl:k')) < first, 'the window is fixed, later hits do not push it forward');
  });

  it('starts a fresh window once the key expired', async () => {
    const store = new RedisRateLimitStore(runner, { keyPrefix: 't3:' });
    assert.equal((await store.consume('k', 1, 60_000)).allowed, true);
    assert.equal((await store.consume('k', 1, 60_000)).allowed, false);
    await redis.pexpire('t3:rl:k', 1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const fresh = await store.consume('k', 1, 60_000);
    assert.deepEqual([fresh.allowed, fresh.count], [true, 1]);
  });

  it('repairs a counter that lost its TTL instead of blocking the client forever', async () => {
    const store = new RedisRateLimitStore(runner, { keyPrefix: 't4:' });
    await store.consume('k', 1, 10_000);
    await redis.persist('t4:rl:k');
    assert.equal(await redis.pttl('t4:rl:k'), -1);
    const blocked = await store.consume('k', 1, 10_000);
    assert.equal(blocked.allowed, false);
    const ttl = await redis.pttl('t4:rl:k');
    assert.ok(ttl > 0 && ttl <= 10_000);
  });

  it('prefixes keys and bounds client-controlled key size', async () => {
    const store = new RedisRateLimitStore(runner, { keyPrefix: 't5:' });
    await store.consume('short', 5, 1_000);
    await store.consume('x'.repeat(5_000), 5, 1_000);
    const keys = (await redis.keys('t5:*')).sort();
    assert.equal(keys.length, 2);
    assert.ok(keys.every((key) => key.startsWith('t5:rl:') && key.length < 100));
  });

  it('shares counters between instances that use the same Redis (horizontal scaling)', async () => {
    const shared = new RedisMock();
    const instanceA = new RateLimiter(new RedisRateLimitStore(shared, { keyPrefix: 'shared:' }), { name: 'public', limit: 5, windowMs: 60_000, onStoreError: 'open' });
    const instanceB = new RateLimiter(new RedisRateLimitStore(shared.duplicate(), { keyPrefix: 'shared:' }), { name: 'public', limit: 5, windowMs: 60_000, onStoreError: 'open' });

    const allowed: boolean[] = [];
    for (let i = 0; i < 4; i++) allowed.push((await instanceA.consume('9.9.9.9')).allowed);
    for (let i = 0; i < 4; i++) allowed.push((await instanceB.consume('9.9.9.9')).allowed);
    assert.equal(allowed.filter(Boolean).length, 5, 'eight requests over two instances: only the limit gets through');
    assert.equal((await instanceB.consume('8.8.8.8')).allowed, true, 'other clients are unaffected');
  });

  it('turns Redis failures into a store error and opens a circuit so outages do not add timeouts to every request', async () => {
    let calls = 0;
    let now = 0;
    const broken: RedisScriptRunner = {
      eval: () => {
        calls += 1;
        return Promise.reject(new Error('connect ECONNREFUSED redis://:s3cret@10.0.0.5:6379'));
      },
    };
    const store = new RedisRateLimitStore(broken, { failureThreshold: 3, cooldownMs: 5_000, now: () => now });
    for (let i = 0; i < 3; i++) {
      await assert.rejects(store.consume('k', 1, 1_000), (error: unknown) => error instanceof RateLimitStoreUnavailableError && !String(error.message).includes('s3cret'));
    }
    assert.equal(calls, 3);
    await assert.rejects(store.consume('k', 1, 1_000), RateLimitStoreUnavailableError);
    assert.equal(calls, 3, 'the open circuit answers without touching Redis');

    now = 5_000;
    await assert.rejects(store.consume('k', 1, 1_000), RateLimitStoreUnavailableError);
    assert.equal(calls, 4, 'after the cooldown one attempt is made again');
  });

  it('rejects replies it does not understand', async () => {
    const store = new RedisRateLimitStore({ eval: () => Promise.resolve('OK') });
    await assert.rejects(store.consume('k', 1, 1_000), RateLimitStoreUnavailableError);
  });
});

class DownStore implements RateLimitStore {
  consume(): Promise<RateLimitDecision> {
    return Promise.reject(new Error('redis://user:topsecret@cache.internal:6379 refused'));
  }
}

describe('RateLimiter failure policy', () => {
  const make = (mode: 'open' | 'closed', logs: string[], clock: () => number = () => 0) =>
    new RateLimiter(new DownStore(), { name: 'x', limit: 1, windowMs: 1_000, onStoreError: mode, logger: { error: (message) => logs.push(message) }, now: clock, logIntervalMs: 60_000 });

  it('fails open for read limiters: the request goes through and the outage is flagged', async () => {
    const result = await make('open', []).consume('ip');
    assert.deepEqual(result, { allowed: true, retryAfterSeconds: 0, degraded: true });
  });

  it('fails closed for money/abuse-sensitive limiters: the request is refused with a short retry hint', async () => {
    const result = await make('closed', []).consume('ip');
    assert.deepEqual(result, { allowed: false, retryAfterSeconds: 5, degraded: true });
  });

  it('logs store failures at most once per interval, counting the rest, and never the connection string', async () => {
    const logs: string[] = [];
    let now = 0;
    const limiter = make('open', logs, () => now);
    for (let i = 0; i < 50; i++) await limiter.consume('ip');
    assert.equal(logs.length, 1);
    now = 61_000;
    await limiter.consume('ip');
    assert.equal(logs.length, 2);
    assert.match(logs[1]!, /49 similar errors suppressed/);
    for (const line of logs) assert.ok(!/topsecret|cache\.internal/.test(line), line);
    assert.match(logs[0]!, /fails open/);
  });

  it('uses the counters of the store when it works, namespaced by limiter name', async () => {
    const store = new InMemoryRateLimitStore();
    const a = new RateLimiter(store, { name: 'a', limit: 1, windowMs: 1_000, onStoreError: 'open' });
    const b = new RateLimiter(store, { name: 'b', limit: 1, windowMs: 1_000, onStoreError: 'open' });
    assert.equal((await a.consume('ip')).allowed, true);
    assert.equal((await a.consume('ip')).allowed, false);
    assert.equal((await b.consume('ip')).allowed, true, 'another limiter has its own counter for the same client');
  });
});

describe('rate limit guards over HTTP', () => {
  @Controller('r')
  class ReadController {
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

  const bootInstance = async (store: RateLimitStore, trustProxyHops = 0) => {
    @Module({
      controllers: [ReadController],
      providers: [{ provide: RATE_LIMIT_STORE, useValue: store }, { provide: APP_FILTER, useClass: AllExceptionsFilter }, PublicRateLimitGuard, CheckoutRateLimitGuard],
    })
    class TestModule {}
    const app = await NestFactory.create<NestExpressApplication>(TestModule, { logger: false });
    if (trustProxyHops > 0) app.set('trust proxy', trustProxyHops);
    await app.listen(0, '127.0.0.1');
    const base = (await app.getUrl()).replace('[::1]', '127.0.0.1');
    return { app, base };
  };

  const apps: NestExpressApplication[] = [];
  after(async () => {
    for (const app of apps) await app.close();
  });

  it('two API instances behind one shared store enforce a single limit per client', async () => {
    const shared = new InMemoryRateLimitStore();
    const [one, two] = await Promise.all([bootInstance(shared), bootInstance(shared)]);
    apps.push(one.app, two.app);

    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) statuses.push((await fetch(`${one.base}/r/pay`)).status);
    for (let i = 0; i < 6; i++) statuses.push((await fetch(`${two.base}/r/pay`)).status);
    assert.equal(statuses.filter((status) => status === 200).length, 10, 'checkout allows 10 per minute in total, not per instance');
    assert.equal(statuses.filter((status) => status === 429).length, 2);
  });

  it('answers 429 with Retry-After once the limit is reached', async () => {
    const { app, base } = await bootInstance(new InMemoryRateLimitStore());
    apps.push(app);
    for (let i = 0; i < 10; i++) assert.equal((await fetch(`${base}/r/pay`)).status, 200);
    const blocked = await fetch(`${base}/r/pay`);
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers.get('retry-after')) >= 1);
  });

  it('fails open on read endpoints and closed on checkout when the store is down', async () => {
    const { app, base } = await bootInstance(new DownStore());
    apps.push(app);
    assert.equal((await fetch(`${base}/r/read`)).status, 200);

    const refused = await fetch(`${base}/r/pay`);
    assert.equal(refused.status, 503);
    assert.equal(refused.headers.get('retry-after'), '5');
    const body = (await refused.json()) as { error: { code: string; message: string } };
    assert.equal(body.error.code, 'service_unavailable');
    assert.ok(!/topsecret|redis/i.test(body.error.message));
  });

  it('keys on the client address behind TRUST_PROXY_HOPS, so spoofed X-Forwarded-For entries do not evade the limit', async () => {
    const { app, base } = await bootInstance(new InMemoryRateLimitStore(), 1);
    apps.push(app);
    // One trusted proxy appends the real client address; whatever the client put before it is untrusted
    const hit = (spoofed: string) => fetch(`${base}/r/pay`, { headers: { 'x-forwarded-for': `${spoofed}, 203.0.113.7` } }).then((response) => response.status);
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) statuses.push(await hit(`10.0.0.${i}`));
    assert.equal(statuses.filter((status) => status === 429).length, 2);
    const other = await fetch(`${base}/r/pay`, { headers: { 'x-forwarded-for': '10.0.0.1, 198.51.100.9' } });
    assert.equal(other.status, 200, 'a different real client has its own allowance');
  });
});
