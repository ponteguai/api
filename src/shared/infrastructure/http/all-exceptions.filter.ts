import { type ArgumentsHost, Catch, type ExceptionFilter, HttpException, Logger } from '@nestjs/common';
import type { Request, Response } from 'express';
import { DomainError, RateLimitedError } from '../../domain/errors';
import { KeyManagementError } from '../crypto/key-encryption-key';
import { NoopErrorReporter, type ErrorReporter } from '../observability/error-reporter';
import { routeTemplate, type AuthedLike } from '../observability/http-middleware';
import { requestContext } from '../observability/request-context';

const STATUS_BY_CODE: Record<string, number> = {
  validation_error: 400,
  unauthenticated: 401,
  plan_limit_reached: 402,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  business_rule_violation: 422,
  billing_not_configured: 422,
  refund_not_supported: 422,
  tenant_suspended: 403,
  gateway_error: 502,
  service_unavailable: 503,
  rate_limited: 429,
};

/**
 * Turns every exception into the API's error shape, always with the request id so a support ticket can be traced to a
 * log line. Domain errors and HTTP errors are expected outcomes and are not reported; unexpected exceptions (bugs) and
 * the key service being down are logged with their stack and sent to the error reporter.
 */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger(AllExceptionsFilter.name);

  constructor(private readonly reporter: ErrorReporter = new NoopErrorReporter()) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const response = http.getResponse<Response>();
    const request = http.getRequest<Request>();
    const requestId = requestContext.getStore()?.requestId ?? (response.getHeader('x-request-id') as string | undefined);
    const send = (status: number, code: string, message: string, details?: Record<string, unknown>) =>
      response.status(status).json({ error: { code, message, ...(details ? { details } : {}), requestId } });

    if (exception instanceof DomainError) {
      if (exception instanceof RateLimitedError) response.setHeader('Retry-After', String(Math.max(1, Math.ceil(exception.retryAfterSeconds))));
      send(STATUS_BY_CODE[exception.code] ?? 400, exception.code, exception.message, exception.details);
      return;
    }

    // The key service is down or refused us: not the caller's fault, and the message carries no provider detail
    if (exception instanceof KeyManagementError) {
      this.logger.error(exception.message);
      this.report(exception, request, requestId);
      send(503, 'key_service_unavailable', 'A required security service is temporarily unavailable');
      return;
    }

    if (exception instanceof HttpException) {
      send(exception.getStatus(), 'http_error', exception.message);
      return;
    }

    this.logger.error(exception instanceof Error ? exception : `unhandled non-error value thrown (${typeof exception})`);
    this.report(exception, request, requestId);
    send(500, 'internal_error', 'Internal server error');
  }

  private report(exception: unknown, request: Request, requestId: string | undefined): void {
    const authed = request as AuthedLike;
    this.reporter.capture(exception, {
      requestId,
      tenantId: authed.actor?.tenantId,
      userId: authed.currentUser?.id,
      method: request.method,
      route: routeTemplate(request),
    });
  }
}
