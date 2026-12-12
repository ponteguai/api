import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { describe, it } from 'node:test';
import { loadEnv } from '../../../shared/infrastructure/config/env';
import { createIntegrationProbes, describeIntegrations, mcpServerProbe } from './health-sources';

const secrets = {
  DATABASE_URL: 'postgres://app:db-password-123@db:5432/ponteguai',
  MASTER_KEY: randomBytes(32).toString('base64'),
  CLERK_SECRET_KEY: 'sk_live_clerk_secret_value',
  CLERK_WEBHOOK_SECRET: 'whsec_clerk_webhook_value',
  REDIS_URL: 'rediss://default:redis-password-123@redis:6379',
  LLM_API_KEY: 'vck_llm_key_value_123456',
  EVOLUTION_API_URL: 'https://evolution.example.com',
  EVOLUTION_API_KEY: 'evolution-project-key-123',
  EVOLUTION_INSTANCE_PREFIX: 'ponteguai-',
  STRIPE_SECRET_KEY: 'sk_live_stripe_secret_value',
  STRIPE_WEBHOOK_SECRET: 'whsec_stripe_webhook_value',
  APP_URL: 'https://app.example.com',
  EMAIL_FROM: 'no-reply@example.com',
  BREVO_SMTP_USER: 'brevo-user-123',
  BREVO_SMTP_PASS: 'brevo-password-123',
  RESEND_API_KEY: 're_resend_key_value',
  SENTRY_DSN: 'https://public-key-123@o1.ingest.sentry.io/42',
  SUPABASE_URL: 'https://project.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'supabase-service-role-key-value',
  VERCEL_API_TOKEN: 'vercel-token-value-123',
  VERCEL_PROJECT_ID: 'prj_123',
};

describe('describeIntegrations', () => {
  it('reports what is configured without a single secret value', () => {
    const integrations = describeIntegrations(loadEnv(secrets));
    const serialized = JSON.stringify(integrations);
    for (const name of ['DATABASE_URL', 'MASTER_KEY', 'CLERK_SECRET_KEY', 'CLERK_WEBHOOK_SECRET', 'REDIS_URL', 'LLM_API_KEY', 'EVOLUTION_API_KEY', 'STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'BREVO_SMTP_PASS', 'BREVO_SMTP_USER', 'RESEND_API_KEY', 'SENTRY_DSN', 'SUPABASE_SERVICE_ROLE_KEY', 'VERCEL_API_TOKEN'] as const) {
      assert.ok(!serialized.includes(secrets[name]), `${name} leaked`);
    }
    for (const fragment of ['db-password-123', 'redis-password-123', 'public-key-123']) assert.ok(!serialized.includes(fragment), `${fragment} leaked`);

    const byName = Object.fromEntries(integrations.map((item) => [item.name, item]));
    assert.deepEqual(byName.llm!.details, { host: 'ai-gateway.vercel.sh', model: 'openai/gpt-4o-mini', keySet: true });
    assert.deepEqual(byName.evolution!.details, { host: 'evolution.example.com', gatekeeperPrefix: 'ponteguai-' });
    assert.equal(byName.email!.details.providers, 'brevo, resend');
    assert.equal(byName.stripe!.details.mode, 'live');
    assert.equal(byName.sentry!.details.host, 'o1.ingest.sentry.io');
    assert.equal(byName.mcp_server!.details.url, 'http://mcp:3100/health');
  });

  it('marks what is missing as not configured', () => {
    const env = loadEnv({ DATABASE_URL: secrets.DATABASE_URL, MASTER_KEY: secrets.MASTER_KEY, CLERK_SECRET_KEY: 'sk_test_x', MCP_HEALTH_URL: 'off' });
    const configured = Object.fromEntries(describeIntegrations(env).map((item) => [item.name, item.configured]));
    assert.deepEqual(configured, {
      database: true,
      redis: false,
      llm: false,
      design_llm: false,
      evolution: false,
      email: false,
      stripe: false,
      storage: false,
      vercel_domains: false,
      clerk: true,
      sentry: false,
      mcp_server: false,
    });
    assert.deepEqual(createIntegrationProbes(env, fetch), { llm: null, evolution: null });
  });
});

describe('mcpServerProbe', () => {
  it('reads the version when reported and caches the answer for a while', async () => {
    let calls = 0;
    let now = Date.parse('2026-12-11T12:00:00Z');
    const fetchFn = (() => {
      calls += 1;
      return Promise.resolve(new Response(JSON.stringify({ status: 'ok', version: '1.2.3' }), { status: 200 }));
    }) as typeof fetch;
    const probe = mcpServerProbe('http://mcp:3100/health', fetchFn, () => new Date(now));
    assert.deepEqual({ ...(await probe()), latencyMs: 0 }, { reachable: true, version: '1.2.3', error: null, latencyMs: 0, checkedAt: new Date(now) });
    await probe();
    assert.equal(calls, 1);
    now += 31_000;
    await probe();
    assert.equal(calls, 2);
  });

  it('reports an unreachable server with a short code only', async () => {
    const fetchFn = (() => Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }))) as typeof fetch;
    const result = await mcpServerProbe('http://mcp:3100/health', fetchFn)();
    assert.equal(result.reachable, false);
    assert.equal(result.error, 'ENOTFOUND');
    const failing = await mcpServerProbe('http://mcp:3100/health', (() => Promise.resolve(new Response('nope', { status: 503 }))))();
    assert.deepEqual([failing.reachable, failing.version, failing.error], [false, null, 'HTTP 503']);
  });
});

describe('createIntegrationProbes', () => {
  it('checks Evolution behind a gatekeeper like the doctor does (404 = key accepted)', async () => {
    const urls: string[] = [];
    const probes = createIntegrationProbes(loadEnv(secrets), ((url: string) => {
      urls.push(url);
      return Promise.resolve(new Response('{}', { status: 404 }));
    }) as typeof fetch);
    assert.match(await probes.evolution!(), /project key accepted/);
    assert.deepEqual(urls, ['https://evolution.example.com/gatekeeper/instances/ponteguai-health-probe/connect']);
  });

  it('fails the Evolution check when the key is rejected', async () => {
    const probes = createIntegrationProbes(loadEnv(secrets), (() => Promise.resolve(new Response('{}', { status: 401 }))));
    await assert.rejects(probes.evolution!(), /API key was rejected \(HTTP 401\)/);
  });
});
