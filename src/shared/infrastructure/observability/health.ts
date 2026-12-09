import { readdirSync } from 'node:fs';
import path from 'node:path';

export interface HealthProbe {
  readonly name: string;
  /** Resolves (optionally with a short detail such as "applied 14/14") or throws when the dependency is not usable. */
  check(): Promise<string | undefined>;
}

export interface CheckResult {
  status: 'ok' | 'fail';
  latencyMs: number;
  /** Never a connection string or provider message: a short code or class name. */
  detail?: string;
}

export interface ReadinessReport {
  ready: boolean;
  checks: Record<string, CheckResult>;
}

class ProbeTimeoutError extends Error {
  constructor() {
    super('timeout');
    this.name = 'timeout';
  }
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new ProbeTimeoutError()), ms);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error('probe failed'));
      },
    );
  });
}

// ECONNREFUSED, 28P01, timeout, ... Anything else (which could carry hostnames or credentials) collapses to "error"
function safeDetail(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  const candidate = typeof code === 'string' ? code : error instanceof Error ? error.name : '';
  return /^[A-Za-z0-9_-]{1,40}$/.test(candidate) ? candidate : 'error';
}

/**
 * Readiness = "can this instance serve traffic right now". Probes run in parallel, each bounded by a timeout. Once the
 * process starts shutting down it reports not ready, so the load balancer stops sending traffic before the server closes.
 */
export class ReadinessService {
  private draining = false;

  constructor(
    private readonly probes: readonly HealthProbe[],
    private readonly timeoutMs: number,
  ) {}

  beginDraining(): void {
    this.draining = true;
  }

  async check(): Promise<ReadinessReport> {
    const entries = await Promise.all(
      this.probes.map(async (probe): Promise<[string, CheckResult]> => {
        const started = Date.now();
        try {
          const detail = await withTimeout(probe.check(), this.timeoutMs);
          return [probe.name, { status: 'ok', latencyMs: Date.now() - started, ...(detail ? { detail } : {}) }];
        } catch (error) {
          return [probe.name, { status: 'fail', latencyMs: Date.now() - started, detail: safeDetail(error) }];
        }
      }),
    );
    const checks = Object.fromEntries(entries);
    if (this.draining) checks.lifecycle = { status: 'fail', latencyMs: 0, detail: 'shutting-down' };
    return { ready: Object.values(checks).every((check) => check.status === 'ok'), checks };
  }
}

interface Queryable {
  query(text: string): Promise<{ rows: Array<Record<string, unknown>> }>;
}

export const databaseProbe = (pool: Queryable): HealthProbe => ({
  name: 'database',
  async check() {
    await pool.query('select 1');
    return undefined;
  },
});

export const redisProbe = (redis: { ping(): Promise<string> }): HealthProbe => ({
  name: 'redis',
  async check() {
    if ((await redis.ping()) !== 'PONG') throw new Error('unexpected reply');
    return undefined;
  },
});

/** The `.sql` files shipped with this build, in order. */
export function listMigrationFiles(directory = path.join(__dirname, '..', 'persistence', 'migrations')): string[] {
  return readdirSync(directory)
    .filter((file) => file.endsWith('.sql'))
    .sort();
}

/** Ready only when every migration of this build has been applied (a newer schema than the code is fine: rolling deploys). */
export const migrationsProbe = (pool: Queryable, expected: readonly string[]): HealthProbe => ({
  name: 'migrations',
  async check() {
    const { rows } = await pool.query('select name from migrations.applied');
    const applied = new Set(rows.map((row) => String(row.name)));
    const missing = expected.filter((name) => !applied.has(name));
    if (missing.length > 0) throw Object.assign(new Error('pending migrations'), { code: `pending-${missing.length}` });
    return `applied ${expected.length}/${expected.length}`;
  },
});
