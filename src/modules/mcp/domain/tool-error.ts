import { DomainError, RateLimitedError } from '../../../shared/domain/errors';

/** Machine-readable reasons a tool call can fail. Stable: AI clients and prompts may branch on them. */
export const MCP_ERROR_CODES = [
  'invalid_input',
  'unknown_tool',
  'no_company',
  'tenant_required',
  'tenant_not_found',
  'forbidden',
  'ai_access_disabled',
  'tenant_suspended',
  'rate_limited',
  'validation_error',
  'not_found',
  'conflict',
  'business_rule_violation',
  'plan_limit_reached',
  'service_unavailable',
  'response_too_large',
  'timeout',
  'internal_error',
] as const;
export type McpErrorCode = (typeof MCP_ERROR_CODES)[number];

/** A failed tool call, in the shape clients receive: `{ error: { code, message, details? } }`. */
export class McpToolError extends Error {
  constructor(
    readonly code: McpErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'McpToolError';
  }
}

const FROM_DOMAIN: Record<string, McpErrorCode> = {
  validation_error: 'validation_error',
  not_found: 'not_found',
  conflict: 'conflict',
  business_rule_violation: 'business_rule_violation',
  refund_not_supported: 'business_rule_violation',
  forbidden: 'forbidden',
  unauthenticated: 'forbidden',
  tenant_suspended: 'tenant_suspended',
  plan_limit_reached: 'plan_limit_reached',
  rate_limited: 'rate_limited',
  service_unavailable: 'service_unavailable',
  gateway_error: 'service_unavailable',
};

/**
 * The tool error for anything a use case may throw. Domain errors are expected outcomes whose messages are written for
 * people (and safe to show); everything else is a bug or an outage and becomes a generic `internal_error`: nothing from the
 * original error (stack, SQL, provider text) is sent to the AI client.
 */
export function toToolError(error: unknown): McpToolError {
  if (error instanceof McpToolError) return error;
  if (error instanceof RateLimitedError) return new McpToolError('rate_limited', error.message, { retryAfterSeconds: error.retryAfterSeconds });
  if (error instanceof DomainError) {
    const code = FROM_DOMAIN[error.code] ?? 'internal_error';
    if (code === 'internal_error') return new McpToolError('internal_error', 'The request could not be completed. Try again later.');
    return new McpToolError(code, error.message, error.details);
  }
  return new McpToolError('internal_error', 'The request could not be completed. Try again later.');
}
