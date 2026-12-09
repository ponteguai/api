import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import 'reflect-metadata';
import { Controller, Get, Global, Module, Param, Req } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { Request } from 'express';
import { createServer, type Server } from 'node:http';
import { Pool } from 'pg';
import { NotFoundError, TenantSuspendedError } from '../../domain/errors';
import { KeyManagementError } from '../crypto/key-encryption-key';
import { ENV, type Env } from '../config/env';
import { AllExceptionsFilter } from '../http/all-exceptions.filter';
import { PG_POOL } from '../persistence/persistence.module';
import { REDIS_CLIENT } from '../redis/redis.module';
import { ERROR_REPORTER, type ErrorContext, type ErrorReporter } from './error-reporter';
import { ReadinessService } from './health';
import { applyRequestObservability } from './http-setup';
import { createLogger, PinoNestLogger } from './logger';
import { MetricsService } from './metrics';
import { ObservabilityModule } from './observability.module';
import { bindRequestIdentity } from './request-context';

const TENANT = '3f2c1d0e-8a7b-4c6d-9e5f-0a1b2c3d4e5f';
const USER = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const ORDER_TOKEN = 'Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MGFiY2RlZmdoaWo';
const METRICS_TOKEN = 'm'.repeat(40);
const DB_PASSWORD = 'SuperSecretPw123';

class RecordingReporter implements ErrorReporter {
  readonly enabled = true;
  captured: Array<{ error: unknown; context: ErrorContext | undefined }> = [];
  capture(error: unknown, context?: ErrorContext): void {
    this.captured.push({ error, context });
  }
  flush(): Promise<boolean> {
    return Promise.resolve(true);
  }
}

@Controller('v1')
class ProbeRoutes {
  @Get('orders/:id')
  order(@Param('id') id: string) {
    return { id };
  }
  @Get('public/orders/:token')
  publicOrder(@Param('token') token: string) {
    return { length: token.length };
  }
  @Get('me')
  me(@Req() request: Request) {
    // what the auth guards do once the caller is known
    (request as Request & { actor?: unknown }).actor = { tenantId: TENANT, userId: USER };
    bindRequestIdentity({ tenantId: TENANT, userId: USER });
    return { ok: true };
  }
  @Get('missing')
  missing() {
    throw new NotFoundError('Order', 'abc');
  }
  @Get('suspended')
  suspended() {
    throw new TenantSuspendedError({ reason: 'Chargebacks acima do limite', suspendedAt: new Date('2026-03-01T12:00:00Z') });
  }
  @Get('boom')
  boom() {
    throw new Error(`database exploded at postgres://app:${DB_PASSWORD}@db.internal:5432/platform (Bearer abcdefghijklmnop)`);
  }
  @Get('keys')
  keys() {
    throw new KeyManagementError('unavailable', 'KMS decrypt failed (ThrottlingException)');
  }
}

describe('request observability over HTTP', () => {
  const lines: string[] = [];
  const logs = () => lines.map((line) => JSON.parse(line) as Record<string, any>);
  const reporter = new RecordingReporter();
  let apps: NestExpressApplication[] = [];
  let closedPortPool: Pool;

  async function boot(options: { metricsToken?: string; pool?: Pool } = {}) {
    const env = { NODE_ENV: 'test', METRICS_TOKEN: options.metricsToken, HEALTH_CHECK_TIMEOUT_MS: 800 } as Env;
    @Global()
    @Module({
      providers: [
        { provide: ENV, useValue: env },
        { provide: PG_POOL, useValue: options.pool ?? closedPortPool },
        { provide: REDIS_CLIENT, useValue: null },
      ],
      exports: [ENV, PG_POOL, REDIS_CLIENT],
    })
    class Infra {}

    const moduleRef = await Test.createTestingModule({ imports: [Infra, ObservabilityModule], controllers: [ProbeRoutes] })
      .overrideProvider(ERROR_REPORTER)
      .useValue(reporter)
      .compile();
    const app = moduleRef.createNestApplication<NestExpressApplication>({ logger: false });
    const logger = createLogger({ level: 'debug', nodeEnv: 'test', destination: { write: (chunk: string) => void lines.push(chunk) } });
    app.useLogger(new PinoNestLogger(logger));
    applyRequestObservability(app, { logger, metrics: app.get(MetricsService) });
    app.useGlobalFilters(new AllExceptionsFilter(reporter));
    await app.listen(0, '127.0.0.1');
    apps.push(app);
    return { app, base: (await app.getUrl()).replace('[::1]', '127.0.0.1') };
  }

  let base: string;
  let withMetrics: { app: NestExpressApplication; base: string };

  before(async () => {
    // Nothing listens on port 1: the database is "down"
    closedPortPool = new Pool({ connectionString: `postgres://platform_app:${DB_PASSWORD}@127.0.0.1:1/platform`, connectionTimeoutMillis: 500 });
    ({ base } = await boot());
    withMetrics = await boot({ metricsToken: METRICS_TOKEN });
  });

  after(async () => {
    for (const app of apps) await app.close();
    await closedPortPool.end();
    apps = [];
  });

  const logOf = (predicate: (entry: Record<string, any>) => boolean) => logs().filter(predicate);

  describe('request ids', () => {
    it('generates one when the caller sends none, and returns it', async () => {
      const response = await fetch(`${base}/v1/orders/1`);
      assert.match(response.headers.get('x-request-id') ?? '', /^[0-9a-f-]{36}$/);
    });

    it('keeps a sane inbound id so a trace survives the gateway', async () => {
      const response = await fetch(`${base}/v1/orders/1`, { headers: { 'x-request-id': 'gw-1234abcd.trace:7' } });
      assert.equal(response.headers.get('x-request-id'), 'gw-1234abcd.trace:7');
      assert.ok(logOf((entry) => entry.requestId === 'gw-1234abcd.trace:7' && entry.msg === 'request completed').length >= 1);
    });

    it('replaces ids that are too short, too long or not log-safe', async () => {
      for (const bad of ['short', 'x'.repeat(101), '<script>alert(1)</script>', 'has spaces in it', 'semi;colon-1234']) {
        const id = (await fetch(`${base}/v1/orders/1`, { headers: { 'x-request-id': bad } })).headers.get('x-request-id');
        assert.notEqual(id, bad);
        assert.match(id ?? '', /^[0-9a-f-]{36}$/);
      }
    });

    it('puts the request id in error responses, matching the header', async () => {
      const notFound = await fetch(`${base}/v1/missing`, { headers: { 'x-request-id': 'support-ticket-0001' } });
      assert.equal(notFound.status, 404);
      const body = (await notFound.json()) as { error: { code: string; requestId: string } };
      assert.deepEqual([body.error.code, body.error.requestId], ['not_found', 'support-ticket-0001']);

      const boom = await fetch(`${base}/v1/boom`);
      const boomBody = (await boom.json()) as { error: { requestId: string; message: string } };
      assert.equal(boomBody.error.requestId, boom.headers.get('x-request-id'));
    });

    it('sends the structured details of a domain error, e.g. why a tenant is suspended, and omits them otherwise', async () => {
      const suspended = await fetch(`${base}/v1/suspended`);
      assert.equal(suspended.status, 403);
      const body = (await suspended.json()) as { error: { code: string; details?: unknown } };
      assert.equal(body.error.code, 'tenant_suspended');
      assert.deepEqual(body.error.details, { reason: 'Chargebacks acima do limite', suspendedAt: '2026-03-01T12:00:00.000Z' });
      const plain = (await (await fetch(`${base}/v1/missing`)).json()) as { error: Record<string, unknown> };
      assert.ok(!('details' in plain.error));
    });
  });

  describe('access log', () => {
    it('logs the route template, never the raw URL, query string or order token', async () => {
      const before = lines.length;
      const response = await fetch(`${base}/v1/public/orders/${ORDER_TOKEN}?token=${ORDER_TOKEN}&preview=abc123&utm=x`, {
        headers: { authorization: `Bearer ${'a'.repeat(60)}`, cookie: 'session=supersecretcookie', 'x-request-id': 'req-token-0001' },
      });
      assert.equal(response.status, 200);
      const written = lines.slice(before).join('\n');
      const [entry] = logOf((item) => item.requestId === 'req-token-0001' && item.msg === 'request completed');

      assert.equal(entry!.route, '/v1/public/orders/:token');
      assert.equal(entry!.method, 'GET');
      assert.equal(entry!.status, 200);
      assert.equal(typeof entry!.durationMs, 'number');
      for (const secret of [ORDER_TOKEN, 'preview=abc123', 'utm=x', 'supersecretcookie', 'a'.repeat(60)]) {
        assert.ok(!written.includes(secret), `${secret.slice(0, 12)}... must never be logged`);
      }
      assert.deepEqual(Object.keys(entry!).filter((key) => /body|query|header|url|authorization|cookie/i.test(key)), []);
    });

    it('records tenant and user once the caller is known', async () => {
      await fetch(`${base}/v1/me`, { headers: { 'x-request-id': 'req-identity-1' } });
      const [entry] = logOf((item) => item.requestId === 'req-identity-1' && item.msg === 'request completed');
      assert.equal(entry!.tenantId, TENANT);
      assert.equal(entry!.userId, USER);
    });

    it('groups unknown paths under one label instead of echoing them', async () => {
      const response = await fetch(`${base}/v1/does/not/exist/${ORDER_TOKEN}`, { headers: { 'x-request-id': 'req-scan-0001' } });
      assert.equal(response.status, 404);
      const [entry] = logOf((item) => item.requestId === 'req-scan-0001' && item.msg === 'request completed');
      assert.equal(entry!.route, '(unmatched)');
      assert.ok(!lines.join('\n').includes(ORDER_TOKEN));
    });

    it('logs health checks at debug level only, so probes do not flood the info stream', async () => {
      await fetch(`${base}/health/live`, { headers: { 'x-request-id': 'req-health-001' } });
      const [entry] = logOf((item) => item.requestId === 'req-health-001' && item.msg === 'request completed');
      assert.equal(entry!.level, 'debug');
      assert.equal(entry!.route, '/health/live');
    });
  });

  describe('error reporting', () => {
    it('reports unexpected exceptions once, scrubbed in the log, with a generic response', async () => {
      const reported = reporter.captured.length;
      const response = await fetch(`${base}/v1/boom`, { headers: { 'x-request-id': 'req-boom-0001' } });
      assert.equal(response.status, 500);
      const body = (await response.json()) as { error: { code: string; message: string } };
      assert.deepEqual([body.error.code, body.error.message], ['internal_error', 'Internal server error']);

      assert.equal(reporter.captured.length, reported + 1);
      const { context } = reporter.captured.at(-1)!;
      assert.deepEqual([context?.requestId, context?.route, context?.method], ['req-boom-0001', '/v1/boom', 'GET']);

      const written = lines.join('\n');
      assert.ok(!written.includes(DB_PASSWORD), 'the password inside the error message never reaches the logs');
      assert.ok(!written.includes('abcdefghijklmnop'));
      const failure = logOf((item) => item.requestId === 'req-boom-0001' && item.level === 'error');
      assert.ok(failure.length >= 1);
    });

    it('does not report domain errors (404, validation, ...)', async () => {
      const reported = reporter.captured.length;
      assert.equal((await fetch(`${base}/v1/missing`)).status, 404);
      assert.equal((await fetch(`${base}/v1/nope`)).status, 404);
      assert.equal(reporter.captured.length, reported);
    });

    it('reports the key service being down, as 503 without provider details', async () => {
      const reported = reporter.captured.length;
      const response = await fetch(`${base}/v1/keys`);
      assert.equal(response.status, 503);
      const body = (await response.json()) as { error: { code: string; message: string } };
      assert.equal(body.error.code, 'key_service_unavailable');
      assert.ok(!/KMS|Throttling/.test(body.error.message));
      assert.equal(reporter.captured.length, reported + 1);
    });
  });

  describe('GET /metrics', () => {
    it('answers 404 when no METRICS_TOKEN is configured, so the endpoint is not even discoverable', async () => {
      assert.equal((await fetch(`${base}/metrics`)).status, 404);
      assert.equal((await fetch(`${base}/metrics`, { headers: { authorization: `Bearer ${METRICS_TOKEN}` } })).status, 404);
    });

    it('rejects missing or wrong tokens', async () => {
      assert.equal((await fetch(`${withMetrics.base}/metrics`)).status, 401);
      assert.equal((await fetch(`${withMetrics.base}/metrics`, { headers: { authorization: `Bearer ${'x'.repeat(40)}` } })).status, 401);
      assert.equal((await fetch(`${withMetrics.base}/metrics`, { headers: { authorization: `Bearer ${METRICS_TOKEN.slice(0, -1)}` } })).status, 401);
      assert.equal((await fetch(`${withMetrics.base}/metrics`, { headers: { authorization: METRICS_TOKEN } })).status, 401);
    });

    it('serves Prometheus text with bounded labels once authorized', async () => {
      await fetch(`${withMetrics.base}/v1/orders/${USER}`);
      await fetch(`${withMetrics.base}/v1/missing`);
      const response = await fetch(`${withMetrics.base}/metrics`, { headers: { authorization: `Bearer ${METRICS_TOKEN}` } });
      assert.equal(response.status, 200);
      assert.match(response.headers.get('content-type') ?? '', /^text\/plain/);
      const text = await response.text();
      assert.match(text, /ponteguai_http_request_duration_seconds_bucket\{[^}]*method="GET"[^}]*route="\/v1\/orders\/:id"[^}]*status_class="2xx"/);
      assert.match(text, /route="\/v1\/missing"[^}]*status_class="4xx"/);
      assert.ok(!text.includes(USER), 'ids from URLs never become label values');
      assert.match(text, /ponteguai_db_pool_connections\{state="total"\}/);
      assert.match(text, /ponteguai_process_cpu_user_seconds_total/);
    });

    it('counts and times provider calls through the instrumented fetch (success, error status, failure)', async () => {
      const metrics = withMetrics.app.get(MetricsService);
      const upstream: Server = createServer((request, response) => {
        response.statusCode = request.url === '/bad' ? 502 : 200;
        response.end('{}');
      });
      await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
      const port = (upstream.address() as { port: number }).port;
      try {
        const llm = metrics.instrumentFetch('llm');
        assert.equal((await llm(`http://127.0.0.1:${port}/ok`)).status, 200);
        assert.equal((await llm(`http://127.0.0.1:${port}/bad`)).status, 502);
        await assert.rejects(llm('http://127.0.0.1:1/'), TypeError);
        await assert.rejects(metrics.timed('email_brevo', () => Promise.reject(new Error('smtp down'))), /smtp down/);
        assert.equal(await metrics.timed('email_brevo', () => Promise.resolve('sent')), 'sent');
      } finally {
        await new Promise((resolve) => upstream.close(resolve));
      }
      const text = await metrics.render();
      assert.match(text, /ponteguai_provider_calls_total\{provider="llm",outcome="2xx"\} 1/);
      assert.match(text, /ponteguai_provider_calls_total\{provider="llm",outcome="5xx"\} 1/);
      assert.match(text, /ponteguai_provider_calls_total\{provider="llm",outcome="error"\} 1/);
      assert.match(text, /ponteguai_provider_calls_total\{provider="email_brevo",outcome="ok"\} 1/);
      assert.match(text, /ponteguai_provider_calls_total\{provider="email_brevo",outcome="error"\} 1/);
      assert.match(text, /ponteguai_provider_call_duration_seconds_count\{provider="llm"\} 3/);
    });
  });

  describe('health', () => {
    // Health routes are excluded from the global prefix in main.ts; here the app has none, so they live at the root
    it('live and the /health alias answer 200 without touching any dependency (the database here is down)', async () => {
      for (const path of ['/health', '/health/live']) {
        const response = await fetch(`${base}${path}`);
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), { status: 'ok' });
        assert.equal(response.headers.get('cache-control'), 'no-store');
      }
    });

    it('ready answers 503 with per-check status when the database is unreachable, without leaking the connection string', async () => {
      const response = await fetch(`${base}/health/ready`);
      assert.equal(response.status, 503);
      const text = await response.text();
      const body = JSON.parse(text) as { status: string; checks: Record<string, { status: string; detail?: string; latencyMs: number }> };
      assert.equal(body.status, 'not_ready');
      assert.equal(body.checks.database!.status, 'fail');
      assert.equal(body.checks.database!.detail, 'ECONNREFUSED');
      assert.equal(typeof body.checks.database!.latencyMs, 'number');
      for (const leak of [DB_PASSWORD, 'postgres://', '127.0.0.1', 'platform_app']) assert.ok(!text.includes(leak), `${leak} must not appear`);
    });

    it('ready turns 503 as soon as shutdown begins, so load balancers drain the instance', async () => {
      const draining = await boot();
      draining.app.get(ReadinessService).beginDraining();
      const response = await fetch(`${draining.base}/health/ready`);
      assert.equal(response.status, 503);
      const body = (await response.json()) as { checks: Record<string, { detail?: string }> };
      assert.equal(body.checks.lifecycle!.detail, 'shutting-down');
      assert.equal((await fetch(`${draining.base}/health/live`)).status, 200, 'liveness stays up while draining');
    });
  });
});
