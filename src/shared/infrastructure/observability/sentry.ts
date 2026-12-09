import * as Sentry from '@sentry/node';
import type { ErrorContext, ErrorReporter } from './error-reporter';
import { redactDeep, redactHeaders, scrubString } from './redaction';

export interface SentrySettings {
  dsn: string;
  environment: string;
  release?: string | undefined;
  /** Share of error events sent (0-1). */
  sampleRate: number;
  tracesSampleRate: number;
}

interface SentryScope {
  setTag(key: string, value: string): void;
  setUser(user: { id: string } | null): void;
}

/** The slice of the Sentry SDK used here (faked in tests). */
export interface SentryClient {
  init(options: Record<string, unknown>): unknown;
  withScope(callback: (scope: SentryScope) => void): void;
  captureException(error: unknown): string;
  flush(timeoutMs: number): Promise<boolean>;
}

type Loose = Record<string, unknown>;
const record = (value: unknown): Loose => (value !== null && typeof value === 'object' ? (value as Loose) : {});
const list = (value: unknown): Loose[] => (Array.isArray(value) ? value.map(record) : []);

const pathOnly = (url: string): string => {
  try {
    // The path can carry order and preview tokens: scrub it like any other string
    return scrubString(new URL(url, 'http://localhost').pathname);
  } catch {
    return '(unparseable)';
  }
};

const KEPT_HEADERS = /^(x-request-id|user-agent|content-type)$/i;

/**
 * Last line of defence before anything leaves the process: drops bodies, cookies, query strings and personal data, keeps
 * a route path (without its query) and the request id, and scrubs every string that remains.
 */
export function scrubSentryEvent<T extends object>(event: T): T {
  const source = event as Loose;
  const clean: Loose = { ...source };

  if (source.request) {
    const request = record(source.request);
    clean.request = {
      method: request.method,
      url: typeof request.url === 'string' ? pathOnly(request.url) : undefined,
      headers: request.headers ? Object.fromEntries(Object.entries(redactHeaders(record(request.headers))).filter(([name]) => KEPT_HEADERS.test(name))) : undefined,
    };
  }
  if (source.user) clean.user = { id: record(source.user).id };
  if (typeof source.message === 'string') clean.message = scrubString(source.message);

  const exception = record(source.exception);
  if (exception.values) {
    clean.exception = {
      ...exception,
      values: list(exception.values).map((value) => ({ ...value, value: typeof value.value === 'string' ? scrubString(value.value) : value.value })),
    };
  }
  for (const key of ['extra', 'contexts', 'tags'] as const) if (source[key]) clean[key] = redactDeep(source[key]);

  if (Array.isArray(source.breadcrumbs)) {
    clean.breadcrumbs = list(source.breadcrumbs)
      .filter((crumb) => crumb.category !== 'console')
      .map((crumb) => {
        const data = crumb.data ? record(crumb.data) : undefined;
        return redactDeep({ ...crumb, data: data ? { ...data, url: typeof data.url === 'string' ? pathOnly(data.url) : undefined } : undefined });
      });
  }
  return clean as T;
}

export class SentryErrorReporter implements ErrorReporter {
  readonly enabled = true;

  constructor(
    settings: SentrySettings,
    private readonly sentry: SentryClient = Sentry,
  ) {
    sentry.init({
      dsn: settings.dsn,
      environment: settings.environment,
      release: settings.release,
      sampleRate: settings.sampleRate,
      tracesSampleRate: settings.tracesSampleRate,
      sendDefaultPii: false,
      maxBreadcrumbs: 20,
      // The process-level handlers are installed by the application (it logs, flushes and exits in a controlled way)
      integrations: (defaults: Array<{ name: string }>) => defaults.filter((integration) => !/^(OnUncaughtException|OnUnhandledRejection)$/.test(integration.name)),
      beforeSend: (event: object) => scrubSentryEvent(event),
      beforeSendTransaction: (event: object) => scrubSentryEvent(event),
    });
  }

  capture(error: unknown, context: ErrorContext = {}): void {
    this.sentry.withScope((scope) => {
      if (context.requestId) scope.setTag('requestId', context.requestId);
      if (context.tenantId) scope.setTag('tenantId', context.tenantId);
      if (context.method) scope.setTag('http.method', context.method);
      if (context.route) scope.setTag('http.route', context.route);
      if (context.userId) scope.setUser({ id: context.userId });
      this.sentry.captureException(error);
    });
  }

  flush(timeoutMs: number): Promise<boolean> {
    return this.sentry.flush(timeoutMs);
  }
}
