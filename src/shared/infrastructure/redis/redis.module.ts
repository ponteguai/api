import { Global, Inject, Logger, Module, type OnApplicationShutdown } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { RATE_LIMIT_STORE, type RateLimitStore } from '../../application/rate-limit-store.port';
import { ENV, type Env } from '../config/env';
import { InMemoryRateLimitStore } from '../http/in-memory-rate-limit-store';
import { createRedisClient, redactRedisUrl } from './redis-client';
import { RedisRateLimitStore } from './redis-rate-limit-store';

/** Null when REDIS_URL is not configured. */
export const REDIS_CLIENT = Symbol('REDIS_CLIENT');

@Global()
@Module({
  providers: [
    {
      provide: REDIS_CLIENT,
      inject: [ENV],
      useFactory: (env: Env): Redis | null => {
        const logger = new Logger('Redis');
        if (!env.REDIS_URL) {
          logger.log('REDIS_URL is not set: rate limits are kept in memory, per process');
          return null;
        }
        logger.log(`Using Redis at ${redactRedisUrl(env.REDIS_URL)} for shared rate limiting`);
        return createRedisClient({ ...env, REDIS_URL: env.REDIS_URL }, (message) => logger.error(message));
      },
    },
    {
      provide: RATE_LIMIT_STORE,
      inject: [ENV, REDIS_CLIENT],
      useFactory: (env: Env, redis: Redis | null): RateLimitStore =>
        redis ? new RedisRateLimitStore(redis, { keyPrefix: env.REDIS_KEY_PREFIX }) : new InMemoryRateLimitStore(),
    },
  ],
  exports: [REDIS_CLIENT, RATE_LIMIT_STORE],
})
export class RedisModule implements OnApplicationShutdown {
  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis | null) {}

  async onApplicationShutdown(): Promise<void> {
    if (!this.redis) return;
    // QUIT lets pending replies finish; fall back to a hard disconnect if Redis is unreachable
    await this.redis.quit().catch(() => this.redis?.disconnect());
  }
}
