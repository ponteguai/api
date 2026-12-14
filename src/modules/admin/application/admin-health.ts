import type { TenantTransactionRunner } from '../../../shared/application/tenant-transaction-runner.port';
import type { IntegrationActivity, IntegrationStatusRecorder, TrackedIntegration } from '../../../shared/application/integration-status.port';
import { TRACKED_INTEGRATIONS } from '../../../shared/application/integration-status.port';
import { BusinessRuleError, NotFoundError, RateLimitedError } from '../../../shared/domain/errors';

export type HealthStatus = 'ok' | 'degraded' | 'down';

/**
 * - `ok`: working (last call succeeded, or the live check passed);
 * - `failing`: the last call this process made failed (no success since);
 * - `down`: a dependency checked right now is unreachable;
 * - `disabled`: not configured on this deployment;
 * - `unknown`: configured, but nothing was called since this process started (or it is never checked).
 */
export type IntegrationState = 'ok' | 'failing' | 'down' | 'disabled' | 'unknown';

export const INTEGRATION_NAMES = ['database', 'redis', 'llm', 'evolution', 'email', 'stripe', 'storage', 'vercel_domains', 'clerk', 'sentry', 'mcp_server'] as const;
export type IntegrationName = (typeof INTEGRATION_NAMES)[number];

/** Configuration facts only: hosts, model ids, provider names, on/off. Never a key, a password or a full connection string. */
export type IntegrationDetails = Record<string, string | number | boolean | null>;

export interface IntegrationConfig {
  name: IntegrationName;
  configured: boolean;
  details: IntegrationDetails;
}

export interface IntegrationHealth extends IntegrationConfig, IntegrationActivity {
  state: IntegrationState;
  /** True when the state comes from the calls this process made (or a live check), not only from the configuration. */
  observed: boolean;
}

export interface DependencyCheck {
  ok: boolean;
  /** A short code (ECONNREFUSED, timeout...) when it failed. */
  detail: string | null;
  latencyMs: number;
}

export interface McpServerCheck {
  reachable: boolean;
  /** Only when the server reports it on /health. */
  version: string | null;
  error: string | null;
  latencyMs: number;
  checkedAt: Date;
}

export interface RuntimeInfo {
  version: string;
  nodeVersion: string;
  environment: string;
  startedAt: Date;
}

export interface HealthSignals {
  migrationsApplied: string[];
  aiJobs: {
    dead24h: number;
    failed24h: number;
    retrying: number;
    /** Jobs that were due more than the configured backlog threshold ago and were not picked up. */
    overdue: number;
    oldestOverdueSeconds: number | null;
    latestError: { message: string; at: Date } | null;
  };
  domainsFailed: number;
  feePeriodsOverdue: number;
}

export type HealthReasonCode =
  | 'database_unreachable'
  | 'migrations_pending'
  | 'signals_unavailable'
  | 'redis_unreachable'
  | 'integration_failing'
  | 'mcp_unreachable'
  | 'ai_jobs_dead'
  | 'ai_queue_backlog';

export interface HealthReason {
  code: HealthReasonCode;
  severity: Exclude<HealthStatus, 'ok'>;
  integration: IntegrationName | null;
  message: string;
}

export interface PlatformHealth {
  generatedAt: Date;
  status: HealthStatus;
  reasons: HealthReason[];
  api: RuntimeInfo & { uptimeSeconds: number };
  /** Null when the database could not be read. */
  migrations: { applied: number; available: number; pending: string[] } | null;
  mcpServer: { configured: boolean; reachable: boolean | null; version: string | null };
  integrations: IntegrationHealth[];
  /** Null when the database could not be read. */
  aiJobs: HealthSignals['aiJobs'] | null;
  domains: { failed: number } | null;
  feePeriodsOverdue: number | null;
}

/** Everything the health page reads outside the database transaction. */
export interface PlatformHealthSources {
  runtime(): RuntimeInfo;
  integrations(): IntegrationConfig[];
  /** Database and Redis probes (Redis null when it is not configured). */
  dependencies(): Promise<{ database: DependencyCheck; redis: DependencyCheck | null }>;
  /** Null when the check is turned off. */
  mcpServer(): Promise<McpServerCheck | null>;
  /** Migration files shipped with this build; null when they cannot be listed. */
  migrationFiles(): string[] | null;
}

export interface HealthSignalsReader {
  /** System scope. `since` bounds the AI job counts (last 24 h); a queued job due for more than `overdueAfterSeconds` is overdue. */
  signals(since: Date, overdueAfterSeconds: number): Promise<HealthSignals>;
}

export const HEALTH_SIGNALS_READER = Symbol('HealthSignalsReader');
export const PLATFORM_HEALTH_SOURCES = Symbol('PlatformHealthSources');
export const INTEGRATION_PROBES = Symbol('IntegrationProbes');

const DAY_MS = 24 * 60 * 60 * 1000;
const isTracked = (name: IntegrationName): name is TrackedIntegration => (TRACKED_INTEGRATIONS as readonly string[]).includes(name);
const NO_ACTIVITY: IntegrationActivity = { lastSuccessAt: null, lastFailureAt: null, lastError: null, consecutiveFailures: 0 };

export interface HealthInput {
  now: Date;
  runtime: RuntimeInfo;
  configs: IntegrationConfig[];
  activity: Record<TrackedIntegration, IntegrationActivity>;
  dependencies: { database: DependencyCheck; redis: DependencyCheck | null };
  mcp: McpServerCheck | null;
  migrationFiles: string[] | null;
  signals: HealthSignals | null;
}

function liveActivity(check: DependencyCheck, now: Date): IntegrationActivity {
  return check.ok
    ? { lastSuccessAt: now, lastFailureAt: null, lastError: null, consecutiveFailures: 0 }
    : { lastSuccessAt: null, lastFailureAt: now, lastError: check.detail ?? 'error', consecutiveFailures: 1 };
}

function integrationHealth(config: IntegrationConfig, input: HealthInput): IntegrationHealth {
  const { now } = input;
  if (!config.configured) return { ...config, ...NO_ACTIVITY, state: 'disabled', observed: false };
  if (config.name === 'database' || (config.name === 'redis' && input.dependencies.redis)) {
    const check = config.name === 'database' ? input.dependencies.database : input.dependencies.redis!;
    return { ...config, ...liveActivity(check, now), details: { ...config.details, latencyMs: check.latencyMs }, state: check.ok ? 'ok' : 'down', observed: true };
  }
  if (config.name === 'mcp_server' && input.mcp) {
    const mcp = input.mcp;
    const activity = liveActivity({ ok: mcp.reachable, detail: mcp.error, latencyMs: mcp.latencyMs }, mcp.checkedAt);
    return { ...config, ...activity, details: { ...config.details, version: mcp.version, latencyMs: mcp.latencyMs }, state: mcp.reachable ? 'ok' : 'down', observed: true };
  }
  if (isTracked(config.name)) {
    const activity = input.activity[config.name] ?? NO_ACTIVITY;
    const failing = activity.lastFailureAt !== null && (activity.lastSuccessAt === null || activity.lastFailureAt > activity.lastSuccessAt);
    const state: IntegrationState = failing ? 'failing' : activity.lastSuccessAt ? 'ok' : 'unknown';
    return { ...config, ...activity, state, observed: state !== 'unknown' };
  }
  return { ...config, ...NO_ACTIVITY, state: 'unknown', observed: false };
}

/** Pure: turns the probes, the per-process activity and the database signals into the health report. */
export function assessHealth(input: HealthInput): PlatformHealth {
  const integrations = input.configs.map((config) => integrationHealth(config, input));
  const reasons: HealthReason[] = [];
  const byName = (name: IntegrationName) => integrations.find((item) => item.name === name);

  if (!input.dependencies.database.ok) {
    reasons.push({ code: 'database_unreachable', severity: 'down', integration: 'database', message: `The database is unreachable (${input.dependencies.database.detail ?? 'error'})` });
  }
  let migrations: PlatformHealth['migrations'] = null;
  if (input.signals && input.migrationFiles) {
    const applied = new Set(input.signals.migrationsApplied);
    const pending = input.migrationFiles.filter((file) => !applied.has(file));
    migrations = { applied: input.migrationFiles.length - pending.length, available: input.migrationFiles.length, pending };
    if (pending.length > 0) reasons.push({ code: 'migrations_pending', severity: 'down', integration: 'database', message: `${pending.length} migration(s) of this build are not applied: ${pending.join(', ')}` });
  }
  if (!input.signals && input.dependencies.database.ok) {
    reasons.push({ code: 'signals_unavailable', severity: 'degraded', integration: 'database', message: 'The health queries failed: migrations, AI jobs, domains and fees are unknown' });
  }
  if (byName('redis')?.state === 'down') {
    reasons.push({ code: 'redis_unreachable', severity: 'degraded', integration: 'redis', message: `Redis is unreachable (${input.dependencies.redis?.detail ?? 'error'}): rate limits fall back to this process` });
  }
  for (const item of integrations) {
    if (item.state !== 'failing') continue;
    reasons.push({ code: 'integration_failing', severity: 'degraded', integration: item.name, message: `${item.name}: the last call failed (${item.consecutiveFailures} in a row): ${item.lastError ?? 'error'}` });
  }
  if (byName('mcp_server')?.state === 'down') {
    reasons.push({ code: 'mcp_unreachable', severity: 'degraded', integration: 'mcp_server', message: `The MCP server is unreachable (${input.mcp?.error ?? 'error'})` });
  }
  if (input.signals && input.signals.aiJobs.dead24h > 0) {
    reasons.push({ code: 'ai_jobs_dead', severity: 'degraded', integration: 'llm', message: `${input.signals.aiJobs.dead24h} AI job(s) died in the last 24 h: customers got no answer` });
  }
  if (input.signals && input.signals.aiJobs.overdue > 0) {
    const minutes = Math.max(1, Math.round((input.signals.aiJobs.oldestOverdueSeconds ?? 0) / 60));
    reasons.push({ code: 'ai_queue_backlog', severity: 'degraded', integration: 'llm', message: `${input.signals.aiJobs.overdue} AI job(s) are waiting to be processed, the oldest for ${minutes} min: the worker is stopped or cannot keep up` });
  }

  const status: HealthStatus = reasons.some((reason) => reason.severity === 'down') ? 'down' : reasons.length > 0 ? 'degraded' : 'ok';
  return {
    generatedAt: input.now,
    status,
    reasons,
    api: { ...input.runtime, uptimeSeconds: Math.max(0, Math.floor((input.now.getTime() - input.runtime.startedAt.getTime()) / 1000)) },
    migrations,
    mcpServer: { configured: input.mcp !== null, reachable: input.mcp?.reachable ?? null, version: input.mcp?.version ?? null },
    integrations,
    aiJobs: input.signals?.aiJobs ?? null,
    domains: input.signals ? { failed: input.signals.domainsFailed } : null,
    feePeriodsOverdue: input.signals?.feePeriodsOverdue ?? null,
  };
}

/** The platform health page: never throws because a dependency is down, it reports it. */
export class GetPlatformHealth {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly reader: HealthSignalsReader,
    private readonly sources: PlatformHealthSources,
    private readonly recorder: IntegrationStatusRecorder,
    private readonly now: () => Date = () => new Date(),
    private readonly overdueAfterSeconds = 300,
  ) {}

  async execute(): Promise<PlatformHealth> {
    const now = this.now();
    const [dependencies, mcp] = await Promise.all([this.sources.dependencies(), this.sources.mcpServer()]);
    let signals: HealthSignals | null = null;
    if (dependencies.database.ok) {
      try {
        signals = await this.runner.runAsSystem(() => this.reader.signals(new Date(now.getTime() - DAY_MS), this.overdueAfterSeconds));
      } catch {
        signals = null;
      }
    }
    return assessHealth({
      now,
      runtime: this.sources.runtime(),
      configs: this.sources.integrations(),
      activity: this.recorder.snapshot(),
      dependencies,
      mcp,
      migrationFiles: this.sources.migrationFiles(),
      signals,
    });
  }
}

export const PROBED_INTEGRATIONS = ['llm', 'evolution'] as const;
export type ProbedIntegration = (typeof PROBED_INTEGRATIONS)[number];

/** A cheap live call; resolves with a short description or throws. Null when the integration is not configured. */
export type IntegrationProbes = Record<ProbedIntegration, (() => Promise<string>) | null>;

export interface IntegrationCheckResult {
  integration: ProbedIntegration;
  ok: boolean;
  detail: string;
  latencyMs: number;
  checkedAt: Date;
}

/** Default spacing between two live checks of the same integration (per process): the LLM one is a paid call. */
export const LIVE_CHECK_COOLDOWN_MS = 60_000;

/** On-demand live check; the outcome also updates the integration's last success / last error. */
export class CheckIntegration {
  private readonly lastRun = new Map<ProbedIntegration, number>();

  constructor(
    private readonly probes: IntegrationProbes,
    private readonly recorder: IntegrationStatusRecorder,
    private readonly now: () => Date = () => new Date(),
    private readonly cooldownMs = LIVE_CHECK_COOLDOWN_MS,
  ) {}

  async execute(name: string): Promise<IntegrationCheckResult> {
    if (!(PROBED_INTEGRATIONS as readonly string[]).includes(name)) throw new NotFoundError('Live check', name);
    const integration = name as ProbedIntegration;
    const probe = this.probes[integration];
    if (!probe) throw new BusinessRuleError(`${integration} is not configured on this deployment`);

    const started = this.now().getTime();
    const previous = this.lastRun.get(integration);
    if (previous !== undefined && started - previous < this.cooldownMs) {
      const retryAfterSeconds = Math.ceil((this.cooldownMs - (started - previous)) / 1000);
      throw new RateLimitedError(`${integration} was checked moments ago: try again in ${retryAfterSeconds} s`, retryAfterSeconds);
    }
    this.lastRun.set(integration, started);

    let ok = true;
    let detail: string;
    try {
      detail = await probe();
      this.recorder.recordSuccess(integration);
    } catch (error) {
      ok = false;
      this.recorder.recordFailure(integration, error);
      detail = this.recorder.snapshot()[integration].lastError ?? 'error';
    }
    const checkedAt = this.now();
    return { integration, ok, detail, latencyMs: Math.max(0, checkedAt.getTime() - started), checkedAt };
  }
}
