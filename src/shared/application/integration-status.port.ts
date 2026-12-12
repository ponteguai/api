/** External integrations whose calls are recorded by the `IntegrationStatusRecorder`. */
export const TRACKED_INTEGRATIONS = ['llm', 'design_llm', 'evolution', 'email', 'stripe'] as const;
export type TrackedIntegration = (typeof TRACKED_INTEGRATIONS)[number];

/** What this process saw of an integration since it started (in memory, per process, never persisted). */
export interface IntegrationActivity {
  lastSuccessAt: Date | null;
  lastFailureAt: Date | null;
  /** Scrubbed and truncated message of the last failure. */
  lastError: string | null;
  /** Failures since the last success. */
  consecutiveFailures: number;
}

/** Adapters report each call to a third party here; the platform admin health page reads it back. */
export interface IntegrationStatusRecorder {
  recordSuccess(integration: TrackedIntegration): void;
  recordFailure(integration: TrackedIntegration, error: unknown): void;
  snapshot(): Record<TrackedIntegration, IntegrationActivity>;
}

export const INTEGRATION_STATUS = Symbol('IntegrationStatusRecorder');
