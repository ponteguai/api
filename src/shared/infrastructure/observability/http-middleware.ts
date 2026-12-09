import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import type { AppLogger } from './logger';
import { requestContext, type RequestContext } from './request-context';

// What a caller-supplied id may look like: a bounded, log-safe token (never reflect arbitrary header content)
const SAFE_REQUEST_ID = /^[A-Za-z0-9._:-]{8,100}$/;

/** Accepts a sane inbound `X-Request-Id` (so traces survive a gateway), otherwise generates one; always echoes it. */
export function requestIdMiddleware() {
  return (request: Request, response: Response, next: NextFunction): void => {
    const inbound = request.header('x-request-id');
    const requestId = inbound && SAFE_REQUEST_ID.test(inbound) ? inbound : randomUUID();
    response.setHeader('X-Request-Id', requestId);
    requestContext.run({ requestId, ip: request.ip, userAgent: request.header('user-agent') }, next);
  };
}

export type AuthedLike = Request & { actor?: { tenantId?: string; userId?: string }; currentUser?: { id?: string } };

/**
 * The route as declared (`/v1/orders/:id`), never the URL that was requested: raw URLs carry order tokens, preview
 * tokens and ids, and would make metric labels unbounded. Unmatched requests (404 scans) share one label.
 */
export function routeTemplate(request: Request): string {
  const route = (request.route as { path?: unknown } | undefined)?.path;
  return typeof route === 'string' ? `${request.baseUrl}${route}` : '(unmatched)';
}

const QUIET_ROUTES = /^\/(?:health(?:\/.*)?|metrics)$/;

export interface AccessLogOptions {
  logger: Pick<AppLogger, 'info' | 'warn' | 'debug'>;
  /** Called for every finished request (HTTP duration metric). */
  onFinish?: (entry: { method: string; route: string; status: number; durationSeconds: number }) => void;
}

/**
 * One line per request: method, route template, status, duration, tenant, user and request id. Nothing else: no query
 * string, no headers, no bodies. Health checks and metric scrapes are logged at debug level only.
 */
export function accessLogMiddleware({ logger, onFinish }: AccessLogOptions) {
  return (request: Request, response: Response, next: NextFunction): void => {
    const started = process.hrtime.bigint();
    const context: RequestContext | undefined = requestContext.getStore();
    let logged = false;

    const finish = () => {
      if (logged) return;
      logged = true;
      const durationSeconds = Number(process.hrtime.bigint() - started) / 1e9;
      const authed = request as AuthedLike;
      const route = routeTemplate(request);
      const status = response.statusCode;
      const entry = {
        method: request.method,
        route,
        status,
        durationMs: Math.round(durationSeconds * 1000),
        requestId: context?.requestId,
        tenantId: authed.actor?.tenantId ?? context?.tenantId,
        userId: authed.currentUser?.id ?? context?.userId,
      };
      const level = QUIET_ROUTES.test(route) ? 'debug' : status >= 500 ? 'warn' : 'info';
      logger[level](entry, 'request completed');
      onFinish?.({ method: request.method, route, status, durationSeconds });
    };
    // `close` also fires for aborted connections, where `finish` never does
    response.on('finish', finish);
    response.on('close', finish);
    next();
  };
}
