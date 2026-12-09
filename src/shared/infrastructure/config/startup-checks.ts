import type { Env } from './env';

/** Conditions that are legal but risky in production: logged loudly at boot, never fatal. */
export function productionWarnings(env: Pick<Env, 'NODE_ENV' | 'REDIS_URL' | 'TRUST_PROXY_HOPS'>): string[] {
  if (env.NODE_ENV !== 'production') return [];
  const warnings: string[] = [];
  if (!env.REDIS_URL) {
    warnings.push(
      'REDIS_URL is not set: rate limits are counted per process. This is only correct for a single instance; with several ' +
        'replicas every client gets (limit x replicas). Set REDIS_URL before scaling out.',
    );
  }
  if (env.TRUST_PROXY_HOPS === 0) {
    warnings.push(
      'TRUST_PROXY_HOPS is 0: the client IP used by rate limiting is the socket peer. Behind a load balancer or CDN that is the ' +
        'proxy itself, so every visitor shares one allowance. Set it to the number of proxies in front of the API.',
    );
  }
  return warnings;
}
