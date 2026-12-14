import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { TenantTransactionRunner } from '../../../shared/application/tenant-transaction-runner.port';
import { BusinessRuleError, GatewayError, NotFoundError, RateLimitedError } from '../../../shared/domain/errors';
import { IntegrationStatusRegistry } from '../../../shared/infrastructure/observability/integration-status';
import {
  assessHealth,
  CheckIntegration,
  GetPlatformHealth,
  type HealthInput,
  type HealthSignals,
  type IntegrationConfig,
  type PlatformHealthSources,
} from './admin-health';

const NOW = new Date('2026-12-11T12:00:00Z');
const at = (iso: string) => new Date(iso);
const idle = { lastSuccessAt: null, lastFailureAt: null, lastError: null, consecutiveFailures: 0 };

const configs: IntegrationConfig[] = [
  { name: 'database', configured: true, details: {} },
  { name: 'redis', configured: true, details: {} },
  { name: 'llm', configured: true, details: { host: 'ai-gateway.vercel.sh', model: 'openai/gpt-4o-mini', keySet: true } },
  { name: 'stripe', configured: false, details: { billing: false } },
  { name: 'sentry', configured: true, details: {} },
  { name: 'mcp_server', configured: true, details: {} },
];

const signals = (overrides: Partial<HealthSignals> = {}): HealthSignals => ({
  migrationsApplied: ['0001_init.sql', '0002_product_brand_tags.sql'],
  aiJobs: { dead24h: 0, failed24h: 0, retrying: 0, overdue: 0, oldestOverdueSeconds: null, latestError: null },
  domainsFailed: 0,
  feePeriodsOverdue: 0,
  ...overrides,
});

const input = (overrides: Partial<HealthInput> = {}): HealthInput => ({
  now: NOW,
  runtime: { version: '0.4.0', nodeVersion: 'v22.0.0', environment: 'production', startedAt: at('2026-12-11T11:00:00Z') },
  configs,
  activity: { llm: idle, evolution: idle, email: idle, stripe: idle },
  dependencies: { database: { ok: true, detail: null, latencyMs: 3 }, redis: { ok: true, detail: null, latencyMs: 1 } },
  mcp: { reachable: true, version: null, error: null, latencyMs: 5, checkedAt: NOW },
  migrationFiles: ['0001_init.sql', '0002_product_brand_tags.sql'],
  signals: signals(),
  ...overrides,
});

describe('assessHealth', () => {
  it('is ok when every probe passes and nothing failed', () => {
    const health = assessHealth(input());
    assert.equal(health.status, 'ok');
    assert.deepEqual(health.reasons, []);
    assert.deepEqual(health.migrations, { applied: 2, available: 2, pending: [] });
    assert.equal(health.api.uptimeSeconds, 3600);
    const state = Object.fromEntries(health.integrations.map((item) => [item.name, item.state]));
    assert.deepEqual(state, { database: 'ok', redis: 'ok', llm: 'unknown', stripe: 'disabled', sentry: 'unknown', mcp_server: 'ok' });
  });

  it('is degraded when the last language model call failed, with the provider message', () => {
    const llm = { lastSuccessAt: at('2026-12-11T10:00:00Z'), lastFailureAt: at('2026-12-11T11:59:00Z'), lastError: 'The language model rejected the request: Rate limit exceeded', consecutiveFailures: 3 };
    const health = assessHealth(input({ activity: { ...input().activity, llm } }));
    assert.equal(health.status, 'degraded');
    assert.equal(health.integrations.find((item) => item.name === 'llm')?.state, 'failing');
    assert.equal(health.reasons.length, 1);
    assert.equal(health.reasons[0]!.code, 'integration_failing');
    assert.equal(health.reasons[0]!.integration, 'llm');
    assert.match(health.reasons[0]!.message, /Rate limit exceeded/);
  });

  it('is ok again once a call succeeded after the failure, keeping the last error visible', () => {
    const llm = { lastSuccessAt: at('2026-12-11T11:59:30Z'), lastFailureAt: at('2026-12-11T11:59:00Z'), lastError: 'boom', consecutiveFailures: 0 };
    const health = assessHealth(input({ activity: { ...input().activity, llm } }));
    assert.equal(health.status, 'ok');
    const item = health.integrations.find((entry) => entry.name === 'llm')!;
    assert.equal(item.state, 'ok');
    assert.equal(item.lastError, 'boom');
  });

  it('is down when the database is unreachable, without database signals', () => {
    const health = assessHealth(input({ dependencies: { database: { ok: false, detail: 'ECONNREFUSED', latencyMs: 2 }, redis: null }, signals: null }));
    assert.equal(health.status, 'down');
    assert.deepEqual(health.reasons.map((reason) => reason.code), ['database_unreachable']);
    assert.equal(health.migrations, null);
    assert.equal(health.aiJobs, null);
    assert.equal(health.integrations.find((item) => item.name === 'database')?.lastError, 'ECONNREFUSED');
  });

  it('is down when migrations of this build are pending', () => {
    const health = assessHealth(input({ migrationFiles: ['0001_init.sql', '0002_product_brand_tags.sql', '0003_next.sql'] }));
    assert.equal(health.status, 'down');
    assert.deepEqual(health.migrations, { applied: 2, available: 3, pending: ['0003_next.sql'] });
    assert.equal(health.reasons[0]!.code, 'migrations_pending');
  });

  it('is degraded for dead AI jobs, an unreachable Redis or MCP server', () => {
    const health = assessHealth(
      input({
        dependencies: { database: { ok: true, detail: null, latencyMs: 1 }, redis: { ok: false, detail: 'timeout', latencyMs: 2000 } },
        mcp: { reachable: false, version: null, error: 'ENOTFOUND', latencyMs: 4, checkedAt: NOW },
        signals: signals({ aiJobs: { dead24h: 2, failed24h: 1, retrying: 0, overdue: 0, oldestOverdueSeconds: null, latestError: { message: 'add a credit card', at: NOW } } }),
      }),
    );
    assert.equal(health.status, 'degraded');
    assert.deepEqual(health.reasons.map((reason) => reason.code).sort(), ['ai_jobs_dead', 'mcp_unreachable', 'redis_unreachable']);
    assert.deepEqual(health.mcpServer, { configured: true, reachable: false, version: null });
  });

  it('is degraded when due AI jobs are not being picked up (the queue is backed up)', () => {
    const health = assessHealth(input({ signals: signals({ aiJobs: { dead24h: 0, failed24h: 0, retrying: 0, overdue: 3, oldestOverdueSeconds: 780, latestError: null } }) }));
    assert.equal(health.status, 'degraded');
    assert.deepEqual(health.reasons.map((reason) => reason.code), ['ai_queue_backlog']);
    assert.match(health.reasons[0]!.message, /3 AI job\(s\) are waiting.*oldest for 13 min/);
  });
});

describe('GetPlatformHealth', () => {
  const sources = (overrides: Partial<PlatformHealthSources> = {}): PlatformHealthSources => ({
    runtime: () => input().runtime,
    integrations: () => configs,
    dependencies: () => Promise.resolve(input().dependencies),
    mcpServer: () => Promise.resolve(null),
    migrationFiles: () => ['0001_init.sql'],
    ...overrides,
  });
  const runner = { runAsSystem: <T>(work: () => Promise<T>) => work() } as unknown as TenantTransactionRunner;

  it('reads the last 24 h of signals in the system scope and the recorded activity', async () => {
    const registry = new IntegrationStatusRegistry(() => NOW);
    registry.recordFailure('llm', new GatewayError('The language model rejected the request: add a credit card'));
    let since: Date | null = null;
    const reader = { signals: (value: Date) => ((since = value), Promise.resolve(signals({ migrationsApplied: ['0001_init.sql'] }))) };
    const health = await new GetPlatformHealth(runner, reader, sources(), registry, () => NOW).execute();
    assert.equal(since!.toISOString(), '2026-12-10T12:00:00.000Z');
    assert.equal(health.status, 'degraded');
    assert.equal(health.mcpServer.configured, false);
    assert.match(health.integrations.find((item) => item.name === 'llm')!.lastError!, /add a credit card/);
  });

  it('still answers when the health queries fail', async () => {
    const reader = { signals: () => Promise.reject(new Error('permission denied')) };
    const health = await new GetPlatformHealth(runner, reader, sources(), new IntegrationStatusRegistry(), () => NOW).execute();
    assert.equal(health.status, 'degraded');
    assert.equal(health.reasons[0]!.code, 'signals_unavailable');
  });
});

describe('CheckIntegration', () => {
  it('records a live check outcome and refuses a second one within the cooldown', async () => {
    let now = NOW.getTime();
    const registry = new IntegrationStatusRegistry(() => new Date(now));
    const check = new CheckIntegration({ llm: () => Promise.reject(new GatewayError('The language model rejected the request: add a credit card')), evolution: () => Promise.resolve('instances endpoint reachable') }, registry, () => new Date(now));

    const failed = await check.execute('llm');
    assert.equal(failed.ok, false);
    assert.match(failed.detail, /add a credit card/);
    assert.equal(registry.snapshot().llm.consecutiveFailures, 1);

    now += 10_000;
    await assert.rejects(check.execute('llm'), (error: unknown) => error instanceof RateLimitedError && error.retryAfterSeconds === 50);
    const evolution = await check.execute('evolution');
    assert.equal(evolution.ok, true);
    assert.ok(registry.snapshot().evolution.lastSuccessAt);

    now += 60_000;
    assert.equal((await check.execute('llm')).ok, false);
  });

  it('rejects unknown and unconfigured integrations', async () => {
    const check = new CheckIntegration({ llm: null, evolution: null }, new IntegrationStatusRegistry());
    await assert.rejects(check.execute('stripe'), NotFoundError);
    await assert.rejects(check.execute('llm'), BusinessRuleError);
  });
});
