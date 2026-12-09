export interface ErrorContext {
  requestId?: string | undefined;
  tenantId?: string | undefined;
  userId?: string | undefined;
  method?: string | undefined;
  route?: string | undefined;
}

/**
 * Where unexpected failures go (Sentry in production). Only bugs and outages are reported: validation errors, 4xx
 * domain errors and expected provider failures are part of normal operation and never reach it.
 */
export interface ErrorReporter {
  readonly enabled: boolean;
  capture(error: unknown, context?: ErrorContext): void;
  /** Waits (bounded) for pending events to be delivered, e.g. before the process exits. */
  flush(timeoutMs: number): Promise<boolean>;
}

export const ERROR_REPORTER = Symbol('ErrorReporter');

export class NoopErrorReporter implements ErrorReporter {
  readonly enabled = false;
  capture(): void {
    // nothing to report to
  }
  flush(): Promise<boolean> {
    return Promise.resolve(true);
  }
}
