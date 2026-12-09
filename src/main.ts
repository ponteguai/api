import 'reflect-metadata';
import type { Server } from 'node:http';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { json, type NextFunction, type Request, type Response } from 'express';
import { AppModule } from './app.module';
import { RATE_LIMIT_STORE, type RateLimitStore } from './shared/application/rate-limit-store.port';
import { API_PREFIX, UNVERSIONED_ROUTES } from './shared/infrastructure/http/api-version';
import { ResolvePublicCors } from './modules/domains/application/cors-use-cases';
import { publicCorsMiddleware } from './modules/domains/infrastructure/public-cors';
import { deprecatedEnvWarnings, loadEnv, type Env } from './shared/infrastructure/config/env';
import { productionWarnings } from './shared/infrastructure/config/startup-checks';
import { APP_VERSION } from './shared/infrastructure/config/version';
import { AllExceptionsFilter } from './shared/infrastructure/http/all-exceptions.filter';
import { RateLimiter } from './shared/infrastructure/http/rate-limit';
import { trustedFrontendMiddleware } from './shared/infrastructure/http/trusted-frontend';
import { ERROR_REPORTER, type ErrorReporter } from './shared/infrastructure/observability/error-reporter';
import { ReadinessService } from './shared/infrastructure/observability/health';
import { applyRequestObservability } from './shared/infrastructure/observability/http-setup';
import { createLogger, PinoNestLogger, type AppLogger } from './shared/infrastructure/observability/logger';
import { MetricsService } from './shared/infrastructure/observability/metrics';
import { installFatalHandlers, installGracefulShutdown } from './shared/infrastructure/observability/process-lifecycle';

function startupFailure(error: unknown): never {
  // No logger yet (or it failed): one JSON line on stderr, same shape as the rest of the logs
  const message = error instanceof Error ? error.message : 'startup failed';
  process.stderr.write(`${JSON.stringify({ level: 'fatal', service: 'ponteguai-api', msg: message })}\n`);
  process.exit(1);
}

function drainHttp(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve()); // stops accepting; resolves when in-flight requests are done
    server.closeIdleConnections();
  });
}

async function bootstrap(): Promise<void> {
  let env: Env;
  try {
    env = loadEnv(); // fail fast on invalid configuration
  } catch (error) {
    return startupFailure(error);
  }
  const logger: AppLogger = createLogger({ level: env.LOG_LEVEL, nodeEnv: env.NODE_ENV, version: APP_VERSION });
  for (const warning of productionWarnings(env)) logger.warn(warning);
  for (const warning of deprecatedEnvWarnings()) logger.warn(warning);

  const app = await NestFactory.create<NestExpressApplication>(AppModule, { rawBody: true, bufferLogs: true });
  app.useLogger(new PinoNestLogger(logger));
  app.disable('x-powered-by');
  const reporter = app.get<ErrorReporter>(ERROR_REPORTER);
  const metrics = app.get(MetricsService);
  const readiness = app.get(ReadinessService);

  installFatalHandlers({ proc: process, logger, reporter, exit: (code) => process.exit(code) });

  // Dashboard and public APIs are versioned. Operational URLs that are configured elsewhere (provider webhooks, health checks,
  // metrics) and the MCP endpoint (its URL is fixed by the OAuth discovery standard) stay unversioned.
  app.setGlobalPrefix(API_PREFIX, { exclude: UNVERSIONED_ROUTES });
  if (env.TRUST_PROXY_HOPS > 0) app.set('trust proxy', env.TRUST_PROXY_HOPS);

  // First in line: every later middleware, guard, use case and log line sees the request id
  applyRequestObservability(app, { logger, metrics });

  // Design suggestions carry up to three small images (base64): a larger body, but only on that route and only for
  // requests that bring a bearer token. Everything else keeps the small limit. Registered before the global parser,
  // which skips bodies that were already parsed.
  const largeJson = json({ limit: '7mb' });
  app.use(`/${API_PREFIX}/stores`, (request: Request, response: Response, next: NextFunction) => {
    const wantsLarge = request.method === 'POST' && /^\/[^/]+\/theme\/suggest\/?$/.test(request.path) && /^Bearer\s/i.test(request.header('authorization') ?? '');
    return wantsLarge ? largeJson(request, response, next) : next();
  });
  app.useBodyParser('json', { limit: '256kb' });
  // The storefront's own server (shared egress IPs) may vouch for the visitor's IP; see FRONTEND_TRUST_TOKEN. Before anything that counts per IP.
  if (env.FRONTEND_TRUST_TOKEN) app.use(`/${API_PREFIX}/public`, trustedFrontendMiddleware(env.FRONTEND_TRUST_TOKEN, env.FRONTEND_RATE_LIMIT_PER_MINUTE));
  // Browsers on a store's own domains (and the developer's machine) may call the public API
  app.use(
    `/${API_PREFIX}/public`,
    publicCorsMiddleware(
      app.get(ResolvePublicCors, { strict: false }),
      // Read-only lookups: if the shared counter store is down, keep serving
      new RateLimiter(app.get<RateLimitStore>(RATE_LIMIT_STORE, { strict: false }), { name: 'cors-preflight', limit: 300, windowMs: 60_000, onStoreError: 'open' }),
    ),
  );
  app.useGlobalFilters(new AllExceptionsFilter(reporter));

  installGracefulShutdown({
    proc: process,
    logger,
    drainHttp: () => drainHttp(app.getHttpServer()),
    closeApp: () => app.close(),
    onDraining: () => readiness.beginDraining(),
    flush: () => reporter.flush(2_000),
    timeoutMs: env.SHUTDOWN_TIMEOUT_MS,
    exit: (code) => process.exit(code),
  });

  await app.listen(env.PORT);
  logger.info({ port: env.PORT, env: env.NODE_ENV }, 'API listening');
}

bootstrap().catch(startupFailure);
