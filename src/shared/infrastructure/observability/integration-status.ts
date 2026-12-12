import type { IntegrationActivity, IntegrationStatusRecorder, TrackedIntegration } from '../../application/integration-status.port';
import { TRACKED_INTEGRATIONS } from '../../application/integration-status.port';
import { DomainError, GatewayError } from '../../domain/errors';
import { scrubString } from './redaction';

const MAX_ERROR_LENGTH = 300;

/** Provider errors echo what they were given: scrubbed of secrets and personal data, bounded, single line. */
export function describeIntegrationError(error: unknown): string {
  if (!(error instanceof Error)) return 'unexpected error';
  // Our own errors carry a readable message; library errors are more useful with their class (TimeoutError, ...)
  const prefix = error instanceof DomainError || error.name === 'Error' ? '' : error.name;
  const raw = [prefix, error.message].filter(Boolean).join(': ');
  // Admins read this: no e-mail addresses or phone numbers that a provider echoed back
  const personal = raw.replace(/[^\s@<>"',;:]+@[^\s@<>"',;:]+\.[a-z]{2,}/gi, '[email]').replace(/\+?\b\d{10,15}\b/g, '[number]');
  const message = scrubString(personal.replace(/\s+/g, ' ').trim()) || 'unexpected error';
  return message.length > MAX_ERROR_LENGTH ? `${message.slice(0, MAX_ERROR_LENGTH)}...` : message;
}

/** A provider problem, as opposed to a rule of ours refusing the call (validation, not found, plan limit...). */
export function isIntegrationFailure(error: unknown): boolean {
  return error instanceof GatewayError || !(error instanceof DomainError);
}

/** Per-process memory of the last success and failure of each tracked integration. */
export class IntegrationStatusRegistry implements IntegrationStatusRecorder {
  private readonly entries = new Map<TrackedIntegration, IntegrationActivity>();

  constructor(private readonly now: () => Date = () => new Date()) {}

  recordSuccess(integration: TrackedIntegration): void {
    const entry = this.entry(integration);
    entry.lastSuccessAt = this.now();
    entry.consecutiveFailures = 0;
  }

  recordFailure(integration: TrackedIntegration, error: unknown): void {
    const entry = this.entry(integration);
    entry.lastFailureAt = this.now();
    entry.lastError = describeIntegrationError(error);
    entry.consecutiveFailures += 1;
  }

  snapshot(): Record<TrackedIntegration, IntegrationActivity> {
    return Object.fromEntries(TRACKED_INTEGRATIONS.map((name) => [name, { ...this.entry(name) }])) as Record<TrackedIntegration, IntegrationActivity>;
  }

  private entry(integration: TrackedIntegration): IntegrationActivity {
    let entry = this.entries.get(integration);
    if (!entry) {
      entry = { lastSuccessAt: null, lastFailureAt: null, lastError: null, consecutiveFailures: 0 };
      this.entries.set(integration, entry);
    }
    return entry;
  }
}

/**
 * Same object, but every method that returns a promise reports its outcome to the recorder: a fulfilled call is a success,
 * a rejection a failure unless it is one of our own domain rules (see `isIntegrationFailure`). Synchronous methods (e.g. a
 * webhook signature check) are passed through untouched.
 */
export function trackIntegration<T extends object>(target: T, integration: TrackedIntegration, recorder: IntegrationStatusRecorder): T {
  return new Proxy(target, {
    get(object, property) {
      const value: unknown = Reflect.get(object, property, object);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]): unknown => {
        const result: unknown = (value as (...params: unknown[]) => unknown).apply(object, args);
        if (!(result instanceof Promise)) return result;
        return result.then(
          (resolved: unknown) => {
            recorder.recordSuccess(integration);
            return resolved;
          },
          (error: unknown) => {
            if (isIntegrationFailure(error)) recorder.recordFailure(integration, error);
            throw error;
          },
        );
      };
    },
  });
}
