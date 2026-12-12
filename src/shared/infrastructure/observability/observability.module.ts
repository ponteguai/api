import { Global, Inject, Logger, Module } from '@nestjs/common';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import { INTEGRATION_STATUS } from '../../application/integration-status.port';
import { ENV, type Env } from '../config/env';
import { APP_VERSION } from '../config/version';
import { PG_POOL } from '../persistence/persistence.module';
import { REDIS_CLIENT } from '../redis/redis.module';
import { ERROR_REPORTER, NoopErrorReporter, type ErrorReporter } from './error-reporter';
import { databaseProbe, listMigrationFiles, migrationsProbe, ReadinessService, redisProbe, type HealthProbe } from './health';
import { IntegrationStatusRegistry } from './integration-status';
import { HealthController } from './observability.controllers';
import { MetricsService } from './metrics';
import { SentryErrorReporter } from './sentry';

@Global()
@Module({
  controllers: [HealthController],
  providers: [
    { provide: MetricsService, useFactory: () => new MetricsService() },
    { provide: INTEGRATION_STATUS, useFactory: () => new IntegrationStatusRegistry() },
    {
      provide: ERROR_REPORTER,
      inject: [ENV],
      useFactory: (env: Env): ErrorReporter => {
        const logger = new Logger('Sentry');
        if (!env.SENTRY_DSN) {
          logger.log('SENTRY_DSN is not set: error tracking is disabled');
          return new NoopErrorReporter();
        }
        logger.log('Error tracking enabled (unexpected 5xx errors and unhandled rejections only)');
        return new SentryErrorReporter({
          dsn: env.SENTRY_DSN,
          environment: env.SENTRY_ENVIRONMENT ?? env.NODE_ENV,
          release: APP_VERSION,
          sampleRate: env.SENTRY_SAMPLE_RATE,
          tracesSampleRate: env.SENTRY_TRACES_SAMPLE_RATE,
        });
      },
    },
    {
      provide: ReadinessService,
      inject: [ENV, PG_POOL, REDIS_CLIENT],
      useFactory: (env: Env, pool: Pool, redis: Redis | null): ReadinessService => {
        const probes: HealthProbe[] = [databaseProbe(pool)];
        if (redis) probes.push(redisProbe(redis));
        try {
          probes.push(migrationsProbe(pool, listMigrationFiles()));
        } catch {
          new Logger('Health').warn('migration files were not found next to the code: the migrations readiness check is skipped');
        }
        return new ReadinessService(probes, env.HEALTH_CHECK_TIMEOUT_MS);
      },
    },
    {
      // Database pool saturation, read at scrape time
      provide: 'POOL_METRICS',
      inject: [MetricsService, PG_POOL],
      useFactory: (metrics: MetricsService, pool: Pool) => {
        metrics.registerGauge('ponteguai_db_pool_connections', 'Postgres pool connections by state', ['state'], (gauge) => {
          gauge.set({ state: 'total' }, pool.totalCount);
          gauge.set({ state: 'idle' }, pool.idleCount);
          gauge.set({ state: 'waiting' }, pool.waitingCount);
        });
        return true;
      },
    },
  ],
  exports: [MetricsService, ERROR_REPORTER, ReadinessService, INTEGRATION_STATUS],
})
export class ObservabilityModule {
  constructor(@Inject('POOL_METRICS') _poolMetrics: boolean) {}
}
