import { GatewayError } from '../../../shared/domain/errors';
import { resolveStorageProvider, type Env } from '../../../shared/infrastructure/config/env';
import { buildSmtpConfigs } from '../../../shared/infrastructure/email/provider-config';
import { listMigrationFiles, type ReadinessReport } from '../../../shared/infrastructure/observability/health';
import { OpenAiCompatibleProvider } from '../../assistant/infrastructure/openai-provider';
import type { DependencyCheck, IntegrationConfig, IntegrationProbes, McpServerCheck, PlatformHealthSources, RuntimeInfo } from '../application/admin-health';

const hostOf = (url: string | undefined): string | null => {
  if (!url) return null;
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
};

/** What is configured, read from the environment. Only hosts, model ids, provider names and switches: never a secret. */
export function describeIntegrations(env: Env): IntegrationConfig[] {
  let emailProviders: string[] = [];
  try {
    emailProviders = buildSmtpConfigs(env).map((config) => config.name);
  } catch {
    emailProviders = [];
  }
  const storage = resolveStorageProvider(env);
  return [
    { name: 'database', configured: true, details: { poolMax: env.DATABASE_POOL_MAX } },
    { name: 'redis', configured: Boolean(env.REDIS_URL), details: { tls: env.REDIS_URL ? env.REDIS_URL.startsWith('rediss://') : null } },
    { name: 'llm', configured: Boolean(env.LLM_API_KEY), details: { host: hostOf(env.LLM_API_URL), model: env.LLM_MODEL, keySet: Boolean(env.LLM_API_KEY) } },
    { name: 'design_llm', configured: Boolean(env.LLM_API_KEY), details: { host: hostOf(env.LLM_API_URL), model: env.DESIGN_LLM_MODEL ?? env.LLM_MODEL } },
    {
      name: 'evolution',
      configured: Boolean(env.EVOLUTION_API_URL && env.EVOLUTION_API_KEY),
      details: { host: hostOf(env.EVOLUTION_API_URL), gatekeeperPrefix: env.EVOLUTION_INSTANCE_PREFIX ?? null },
    },
    { name: 'email', configured: emailProviders.length > 0, details: { providers: emailProviders.join(', ') || null, fromSet: Boolean(env.EMAIL_FROM) } },
    { name: 'stripe', configured: Boolean(env.STRIPE_SECRET_KEY), details: { billing: Boolean(env.STRIPE_SECRET_KEY), mode: env.STRIPE_SECRET_KEY ? (env.STRIPE_SECRET_KEY.includes('_live_') ? 'live' : 'test') : null, webhookSecretSet: Boolean(env.STRIPE_WEBHOOK_SECRET) } },
    { name: 'storage', configured: storage !== 'none', details: { provider: storage, host: storage === 'supabase' ? hostOf(env.SUPABASE_URL) : null, bucket: storage === 'supabase' ? env.STORAGE_BUCKET : null } },
    { name: 'vercel_domains', configured: Boolean(env.VERCEL_API_TOKEN && env.VERCEL_PROJECT_ID), details: { platformDomain: env.PLATFORM_DOMAIN ?? null, team: Boolean(env.VERCEL_TEAM_ID) } },
    { name: 'clerk', configured: true, details: { webhookSecretSet: Boolean(env.CLERK_WEBHOOK_SECRET), authorizedParties: env.CLERK_AUTHORIZED_PARTIES.length, mcpEnabled: env.MCP_ENABLED === 'true' } },
    { name: 'sentry', configured: Boolean(env.SENTRY_DSN), details: { host: hostOf(env.SENTRY_DSN), environment: env.SENTRY_DSN ? (env.SENTRY_ENVIRONMENT ?? env.NODE_ENV) : null } },
    { name: 'mcp_server', configured: env.MCP_HEALTH_URL !== 'off', details: { url: env.MCP_HEALTH_URL === 'off' ? null : env.MCP_HEALTH_URL } },
  ];
}

const short = (error: unknown): string => {
  if (!(error instanceof Error)) return 'error';
  const cause = (error as { cause?: { code?: unknown } }).cause?.code;
  return typeof cause === 'string' ? cause : error.name === 'Error' ? 'error' : error.name;
};

/** GET <MCP_HEALTH_URL>: up when it answers 2xx; `version` is read when the server reports it. Cached briefly. */
export function mcpServerProbe(url: string, fetchFn: typeof fetch, now: () => Date = () => new Date(), cacheMs = 30_000, timeoutMs = 2_000): () => Promise<McpServerCheck> {
  let cached: McpServerCheck | null = null;
  return async () => {
    const started = now();
    if (cached && started.getTime() - cached.checkedAt.getTime() < cacheMs) return cached;
    let result: McpServerCheck;
    try {
      const response = await fetchFn(url, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: 'application/json' } });
      let version: string | null = null;
      try {
        const body = (await response.json()) as { version?: unknown };
        version = typeof body.version === 'string' && /^[\w.+-]{1,40}$/.test(body.version) ? body.version : null;
      } catch {
        version = null;
      }
      result = { reachable: response.ok, version, error: response.ok ? null : `HTTP ${response.status}`, latencyMs: now().getTime() - started.getTime(), checkedAt: started };
    } catch (error) {
      result = { reachable: false, version: null, error: short(error), latencyMs: now().getTime() - started.getTime(), checkedAt: started };
    }
    cached = result;
    return result;
  };
}

const fromReadiness = (report: ReadinessReport, name: string): DependencyCheck | null => {
  const check = report.checks[name];
  return check ? { ok: check.status === 'ok', detail: check.detail ?? null, latencyMs: check.latencyMs } : null;
};

export function createPlatformHealthSources(options: {
  env: Env;
  readiness: { check(): Promise<ReadinessReport> };
  version: string;
  fetch: typeof fetch;
  startedAt?: Date;
  migrationFiles?: () => string[];
}): PlatformHealthSources {
  const { env } = options;
  const startedAt = options.startedAt ?? new Date(Date.now() - process.uptime() * 1000);
  const mcp = env.MCP_HEALTH_URL === 'off' ? null : mcpServerProbe(env.MCP_HEALTH_URL, options.fetch);
  const files = options.migrationFiles ?? (() => listMigrationFiles());
  return {
    runtime: (): RuntimeInfo => ({ version: options.version, nodeVersion: process.version, environment: env.SENTRY_ENVIRONMENT ?? env.NODE_ENV, startedAt }),
    integrations: () => describeIntegrations(env),
    async dependencies() {
      const report = await options.readiness.check();
      return {
        database: fromReadiness(report, 'database') ?? { ok: false, detail: 'not-checked', latencyMs: 0 },
        redis: env.REDIS_URL ? fromReadiness(report, 'redis') : null,
      };
    },
    mcpServer: async () => (mcp ? mcp() : null),
    migrationFiles() {
      try {
        return files();
      } catch {
        return null;
      }
    },
  };
}

/** Live checks for `POST /v1/admin/health/check/:integration`, the same harmless calls `pnpm doctor` makes. */
export function createIntegrationProbes(env: Env, fetchFn: typeof fetch): IntegrationProbes {
  return {
    llm: env.LLM_API_KEY
      ? async () => {
          const started = Date.now();
          const provider = new OpenAiCompatibleProvider({ apiKey: env.LLM_API_KEY!, baseUrl: env.LLM_API_URL, defaultModel: env.LLM_MODEL, fetch: fetchFn, timeoutMs: 20_000 });
          await provider.complete({ model: null, temperature: 0, tools: [], messages: [{ role: 'user', content: 'Reply with the single word OK.' }] });
          return `${env.LLM_MODEL} answered in ${Date.now() - started} ms`;
        }
      : null,
    evolution:
      env.EVOLUTION_API_URL && env.EVOLUTION_API_KEY
        ? async () => {
            const base = env.EVOLUTION_API_URL!.replace(/\/+$/, '');
            const key = env.EVOLUTION_API_KEY!;
            const prefix = env.EVOLUTION_INSTANCE_PREFIX;
            let response: Response;
            try {
              // Behind a gatekeeper the project key cannot list instances: asking for one that does not exist proves the key (404 = accepted)
              response = prefix
                ? await fetchFn(`${base}/gatekeeper/instances/${prefix}health-probe/connect`, { headers: { 'X-Project-Key': key }, signal: AbortSignal.timeout(10_000) })
                : await fetchFn(`${base}/instance/fetchInstances`, { headers: { apikey: key }, signal: AbortSignal.timeout(10_000) });
            } catch (error) {
              throw new GatewayError(`Could not reach the WhatsApp gateway (${short(error)})`);
            }
            if (response.ok || (prefix && response.status === 404)) return prefix ? `gatekeeper reachable, project key accepted (instances ${prefix}*)` : 'instances endpoint reachable';
            throw new GatewayError(response.status === 401 || response.status === 403 ? `the API key was rejected (HTTP ${response.status})` : `unexpected answer (HTTP ${response.status})`);
          }
        : null,
  };
}
