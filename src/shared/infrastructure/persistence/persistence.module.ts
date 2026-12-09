import { Global, Inject, Logger, Module, type OnApplicationShutdown } from '@nestjs/common';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { TENANT_TRANSACTION_RUNNER } from '../../application/tenant-transaction-runner.port';
import { ENV, type Env } from '../config/env';
import * as schema from './schema';
import { DATABASE, TenantDatabase } from './tenant-database';

export const PG_POOL = Symbol('PG_POOL');

@Global()
@Module({
  providers: [
    {
      provide: PG_POOL,
      inject: [ENV],
      useFactory: (env: Env) => {
        const pool = new Pool({
          connectionString: env.DATABASE_URL,
          max: env.DATABASE_POOL_MAX,
          connectionTimeoutMillis: 5_000,
          idleTimeoutMillis: 30_000,
          query_timeout: 15_000,
        });
        // An idle client error must not crash the process
        pool.on('error', (error) => new Logger('Postgres').error(`pool error: ${error.message}`));
        return pool;
      },
    },
    { provide: DATABASE, inject: [PG_POOL], useFactory: (pool: Pool) => drizzle({ client: pool, schema }) },
    TenantDatabase,
    { provide: TENANT_TRANSACTION_RUNNER, useExisting: TenantDatabase },
  ],
  exports: [DATABASE, TenantDatabase, TENANT_TRANSACTION_RUNNER, PG_POOL],
})
export class PersistenceModule implements OnApplicationShutdown {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  async onApplicationShutdown(): Promise<void> {
    await this.pool.end();
  }
}
