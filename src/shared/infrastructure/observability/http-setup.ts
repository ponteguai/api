import { accessLogMiddleware, requestIdMiddleware } from './http-middleware';
import type { AppLogger } from './logger';
import type { MetricsService } from './metrics';

/** Registers the request id and access log middleware. Must be first in line, so everything after sees the request id. */
export function applyRequestObservability(app: { use(handler: ReturnType<typeof requestIdMiddleware>): unknown }, deps: { logger: AppLogger; metrics: MetricsService }): void {
  app.use(requestIdMiddleware());
  app.use(accessLogMiddleware({ logger: deps.logger, onFinish: (entry) => deps.metrics.observeHttp(entry) }));
}
