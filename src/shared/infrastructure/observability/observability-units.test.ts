import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Logger as NestLogger } from '@nestjs/common';
import { createLogger, PinoNestLogger } from './logger';
import { requestContext } from './request-context';
import { NoopErrorReporter } from './error-reporter';
import { scrubSentryEvent, SentryErrorReporter, type SentryClient } from './sentry';
import { databaseProbe, migrationsProbe, ReadinessService, redisProbe, type HealthProbe } from './health';
import { installFatalHandlers, installGracefulShutdown, type ProcessLike } from './process-lifecycle';

function capture(level = 'debug') {
  const lines: string[] = [];
  const logger = createLogger({ level, nodeEnv: 'test', version: '1.2.3', destination: { write: (chunk: string) => void lines.push(chunk) } });
  return { logger, lines, entries: () => lines.map((line) => JSON.parse(line) as Record<string, any>) };
}

describe('structured logger', () => {
  it('writes one JSON object per line with level name, ISO time, service and version', () => {
    const { logger, entries } = capture();
    logger.info({ orderId: 'o-1' }, 'order paid');
    const [entry] = entries();
    assert.equal(entry!.level, 'info');
    assert.equal(entry!.msg, 'order paid');
    assert.equal(entry!.orderId, 'o-1');
    assert.equal(entry!.service, 'ponteguai-api');
    assert.equal(entry!.version, '1.2.3');
    assert.match(entry!.time, /^\d{4}-\d{2}-\d{2}T/);
  });

  it('redacts secrets in fields and in free text before anything is written', () => {
    const { logger, lines } = capture();
    logger.info(
      { headers: { authorization: 'Bearer abc.def.ghi', 'x-request-id': 'r1' }, body: { password: 'hunter2', note: 'ok' }, image: `data:image/png;base64,${'A'.repeat(500)}` },
      'call failed for sk_live_abcdef1234567890 at https://u:pw@host/x?token=zzz',
    );
    const text = lines.join('');
    for (const secret of ['abc.def.ghi', 'hunter2', 'AAAA', 'sk_live_', 'pw@host', 'token=zzz']) assert.ok(!text.includes(secret), `${secret} leaked`);
    assert.ok(text.includes('"note":"ok"'));
    assert.ok(text.includes('r1'));
  });

  it('serializes errors with their stack but scrubbed', () => {
    const { logger, entries } = capture();
    logger.error({ err: new Error('boom with Bearer abcdefghijklmnop') }, 'failed');
    const [entry] = entries();
    assert.equal(entry!.err.name, 'Error');
    assert.ok(!JSON.stringify(entry).includes('abcdefghijklmnop'));
    assert.match(entry!.err.stack, /at /);
  });

  it('adds the request id, tenant and user of the current request to every line', async () => {
    const { logger, entries } = capture();
    await requestContext.run({ requestId: 'req-42-abcdef', tenantId: 't-1', userId: 'u-1' }, async () => {
      await Promise.resolve();
      logger.info('inside');
    });
    logger.info('outside');
    const [inside, outside] = entries();
    assert.deepEqual([inside!.requestId, inside!.tenantId, inside!.userId], ['req-42-abcdef', 't-1', 'u-1']);
    assert.equal(outside!.requestId, undefined);
  });

  it('respects the configured level', () => {
    const { logger, lines } = capture('warn');
    logger.info('hidden');
    logger.warn('shown');
    assert.equal(lines.length, 1);
  });
});

describe('Nest logger bridge', () => {
  it('routes Nest\'s Logger through pino with its context, scrubbed', () => {
    const { logger, entries } = capture();
    const bridge = new PinoNestLogger(logger);
    NestLogger.overrideLogger(bridge);
    try {
      new NestLogger('Billing').log('plan changed for key sk_test_1234567890abcdef');
      new NestLogger('Billing').warn('slow');
      new NestLogger('Crypto').error(new Error('kms down'));
      new NestLogger('Email').error('send failed', 'Error: x\n    at y (z.js:1:1)');
    } finally {
      NestLogger.overrideLogger(['log', 'error', 'warn']);
    }
    const [plan, slow, kms, mail] = entries();
    assert.deepEqual([plan!.level, plan!.ctx], ['info', 'Billing']);
    assert.ok(!JSON.stringify(plan).includes('sk_test_'));
    assert.deepEqual([slow!.level, slow!.msg], ['warn', 'slow']);
    assert.deepEqual([kms!.level, kms!.ctx, kms!.err.message], ['error', 'Crypto', 'kms down']);
    assert.deepEqual([mail!.ctx, mail!.msg], ['Email', 'send failed']);
    assert.match(mail!.stack, /at y/);
  });
});

describe('Sentry reporting', () => {
  class FakeSentry implements SentryClient {
    options: Record<string, any> = {};
    captured: Array<{ error: unknown; tags: Record<string, string>; user: unknown }> = [];
    private scope = { tags: {} as Record<string, string>, user: null as unknown };
    init(options: Record<string, unknown>) {
      this.options = options;
    }
    withScope(callback: (scope: { setTag(key: string, value: string): void; setUser(user: { id: string } | null): void }) => void) {
      this.scope = { tags: {}, user: null };
      callback({ setTag: (key, value) => void (this.scope.tags[key] = value), setUser: (user) => void (this.scope.user = user) });
    }
    captureException(error: unknown) {
      this.captured.push({ error, tags: this.scope.tags, user: this.scope.user });
      return 'event-id';
    }
    flush() {
      return Promise.resolve(true);
    }
  }
  const settings = { dsn: 'https://key@o1.ingest.sentry.io/1', environment: 'production', release: 'abc123', sampleRate: 0.5, tracesSampleRate: 0 };

  it('initializes with release, environment, sample rates and no default PII, leaving process-level handlers to the app', () => {
    const sentry = new FakeSentry();
    new SentryErrorReporter(settings, sentry);
    assert.deepEqual([sentry.options.release, sentry.options.environment, sentry.options.sampleRate, sentry.options.tracesSampleRate, sentry.options.sendDefaultPii], ['abc123', 'production', 0.5, 0, false]);
    const kept = (sentry.options.integrations as (defaults: Array<{ name: string }>) => Array<{ name: string }>)([{ name: 'Http' }, { name: 'OnUncaughtException' }, { name: 'OnUnhandledRejection' }]);
    assert.deepEqual(kept.map((integration) => integration.name), ['Http']);
  });

  it('tags events with the request id, tenant and route, and only the user id', () => {
    const sentry = new FakeSentry();
    const reporter = new SentryErrorReporter(settings, sentry);
    const error = new Error('bug');
    reporter.capture(error, { requestId: 'req-1', tenantId: 't-1', userId: 'u-1', method: 'POST', route: '/v1/orders/:id' });
    assert.equal(sentry.captured[0]!.error, error);
    assert.deepEqual(sentry.captured[0]!.tags, { requestId: 'req-1', tenantId: 't-1', 'http.method': 'POST', 'http.route': '/v1/orders/:id' });
    assert.deepEqual(sentry.captured[0]!.user, { id: 'u-1' });
  });

  it('scrubs events before they are sent: no bodies, cookies, query strings, emails or tokens', () => {
    const event = scrubSentryEvent({
      message: 'failed with Bearer abcdefghijklmnop',
      user: { id: 'u-1', email: 'maria@example.com', ip_address: '1.2.3.4' },
      request: {
        method: 'POST',
        url: 'https://api.example.com/v1/public/orders/Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MGFiY2RlZmdoaWo?token=abc',
        headers: { authorization: 'Bearer abc', cookie: 'sid=1', 'user-agent': 'curl', 'x-request-id': 'r1', 'x-api-key': 'k' },
        data: { password: 'hunter2' },
        cookies: { sid: '1' },
        query_string: 'token=abc',
      },
      exception: { values: [{ type: 'Error', value: 'db at postgres://app:pw@db.internal/x failed' }] },
      extra: { authorization: 'Bearer x', note: 'fine' },
      breadcrumbs: [
        { category: 'console', message: 'sk_live_secret1234567890' },
        { category: 'http', data: { url: 'https://stripe.test/v1/customers?key=sk_live_abcdef1234567890', status_code: 200 } },
      ],
    });
    const text = JSON.stringify(event);
    for (const leak of ['maria@example.com', '1.2.3.4', 'hunter2', 'sid=1', 'token=abc', 'abcdefghijklmnop', 'pw@db', 'Zm9vYmFy', 'sk_live_']) assert.ok(!text.includes(leak), `${leak} leaked`);
    assert.deepEqual(event.user, { id: 'u-1' });
    assert.equal(event.request.url, '/v1/public/orders/[REDACTED]', 'the path stays, the order token in it does not');
    assert.deepEqual(event.request.headers, { 'user-agent': 'curl', 'x-request-id': 'r1' });
    assert.equal(event.breadcrumbs.length, 1, 'console breadcrumbs are dropped');
    assert.equal((event.extra as Record<string, unknown>).note, 'fine');
  });

  it('does nothing when no DSN is configured', async () => {
    const reporter = new NoopErrorReporter();
    reporter.capture();
    assert.equal(reporter.enabled, false);
    assert.equal(await reporter.flush(), true);
  });
});

describe('readiness probes', () => {
  const ok = (name: string, detail?: string): HealthProbe => ({ name, check: () => Promise.resolve(detail) });
  const failing = (name: string, error: Error): HealthProbe => ({ name, check: () => Promise.reject(error) });

  it('is ready only when every probe passes, reporting each one', async () => {
    const report = await new ReadinessService([ok('database'), ok('redis'), ok('migrations', 'applied 14/14')], 500).check();
    assert.equal(report.ready, true);
    assert.deepEqual(Object.keys(report.checks), ['database', 'redis', 'migrations']);
    assert.equal(report.checks.migrations!.detail, 'applied 14/14');
  });

  it('marks a failing or hanging probe and never exposes provider messages', async () => {
    const hang: HealthProbe = { name: 'redis', check: () => new Promise(() => undefined) };
    const report = await new ReadinessService(
      [failing('database', Object.assign(new Error('connect ECONNREFUSED postgres://u:secret@10.0.0.1/db'), { code: 'ECONNREFUSED' })), hang, failing('migrations', new Error('relation "x" does not exist at 10.0.0.1'))],
      60,
    ).check();
    assert.equal(report.ready, false);
    assert.deepEqual(report.checks.database!.detail, 'ECONNREFUSED');
    assert.deepEqual(report.checks.redis!.detail, 'timeout');
    assert.equal(report.checks.migrations!.detail, 'Error');
    assert.ok(!JSON.stringify(report).includes('secret'));
    assert.ok(!JSON.stringify(report).includes('10.0.0.1'));
  });

  it('database, Redis and migration probes talk to their dependency and judge the answer', async () => {
    assert.equal((await new ReadinessService([databaseProbe({ query: () => Promise.resolve({ rows: [{ '?column?': 1 }] }) })], 500).check()).ready, true);
    assert.equal((await new ReadinessService([redisProbe({ ping: () => Promise.resolve('PONG') })], 500).check()).ready, true);
    assert.equal((await new ReadinessService([redisProbe({ ping: () => Promise.resolve('LOADING') })], 500).check()).ready, false);

    const applied = (names: string[]) => ({ query: () => Promise.resolve({ rows: names.map((name) => ({ name })) }) });
    const expected = ['0001_init.sql', '0002_rls.sql', '0003_identity.sql'];
    assert.equal((await new ReadinessService([migrationsProbe(applied([...expected, '0004_future.sql']), expected)], 500).check()).ready, true, 'a newer schema than the code is fine (rolling deploy)');
    const behind = await new ReadinessService([migrationsProbe(applied(['0001_init.sql']), expected)], 500).check();
    assert.equal(behind.ready, false);
    assert.equal(behind.checks.migrations!.detail, 'pending-2');
  });
});

describe('process lifecycle', () => {
  class FakeProcess implements ProcessLike {
    handlers = new Map<string, (...args: unknown[]) => void>();
    on(event: string, listener: (...args: unknown[]) => void) {
      this.handlers.set(event, listener);
    }
    emit(event: string, ...args: unknown[]) {
      this.handlers.get(event)?.(...args);
    }
  }
  const silent = { fatal: () => undefined, error: () => undefined, warn: () => undefined, info: () => undefined };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

  it('logs, reports, flushes and exits non-zero on an unhandled rejection', async () => {
    const proc = new FakeProcess();
    const events: string[] = [];
    const reported: unknown[] = [];
    installFatalHandlers({
      proc,
      logger: { ...silent, fatal: (object: object) => void events.push(`fatal:${(object as { kind: string }).kind}`) },
      reporter: { enabled: true, capture: (error) => void reported.push(error), flush: () => (events.push('flush'), Promise.resolve(true)) },
      exit: (code) => void events.push(`exit:${code}`),
    });
    const failure = new Error('nobody caught me');
    proc.emit('unhandledRejection', failure);
    proc.emit('uncaughtException', new Error('second failure while exiting'));
    await settle();
    assert.deepEqual(events, ['fatal:unhandledRejection', 'flush', 'exit:1'], 'exit happens after the flush, and only once');
    assert.deepEqual(reported, [failure]);
  });

  it('wraps non-error rejections and exits even if the reporter fails', async () => {
    const proc = new FakeProcess();
    const codes: number[] = [];
    installFatalHandlers({
      proc,
      logger: silent,
      reporter: { enabled: true, capture: () => { throw new Error('sentry broke'); }, flush: () => Promise.reject(new Error('offline')) },
      exit: (code) => void codes.push(code),
    });
    proc.emit('uncaughtException', 'a string was thrown');
    await settle();
    assert.deepEqual(codes, [1]);
  });

  const shutdownDeps = (steps: string[], overrides: Partial<Parameters<typeof installGracefulShutdown>[0]> = {}) => ({
    proc: new FakeProcess(),
    logger: silent,
    onDraining: () => void steps.push('draining'),
    drainHttp: () => (steps.push('http'), Promise.resolve()),
    closeApp: () => (steps.push('app'), Promise.resolve()),
    flush: () => (steps.push('flush'), Promise.resolve()),
    timeoutMs: 5_000,
    exit: (code: number) => void steps.push(`exit:${code}`),
    ...overrides,
  });

  it('on SIGTERM drains readiness first, then HTTP, then the app (worker, pool), flushes and exits 0, once', async () => {
    const steps: string[] = [];
    const deps = shutdownDeps(steps);
    installGracefulShutdown(deps);
    (deps.proc as FakeProcess).emit('SIGTERM');
    (deps.proc as FakeProcess).emit('SIGINT');
    await settle();
    assert.deepEqual(steps, ['draining', 'http', 'app', 'flush', 'exit:0']);
  });

  it('exits 1 when closing fails, and forces an exit when shutdown hangs past the timeout', async () => {
    const failed: string[] = [];
    const failing = shutdownDeps(failed, { closeApp: () => Promise.reject(new Error('pool stuck')) });
    installGracefulShutdown(failing);
    (failing.proc as FakeProcess).emit('SIGTERM');
    await settle();
    assert.deepEqual(failed, ['draining', 'http', 'exit:1']);

    const hung: string[] = [];
    let fire: () => void = () => undefined;
    const hanging = shutdownDeps(hung, {
      closeApp: () => new Promise(() => undefined),
      setTimer: (callback) => {
        fire = callback;
        return {};
      },
    });
    installGracefulShutdown(hanging);
    (hanging.proc as FakeProcess).emit('SIGTERM');
    await settle();
    assert.deepEqual(hung, ['draining', 'http']);
    fire();
    assert.deepEqual(hung, ['draining', 'http', 'exit:1']);
  });
});
