export abstract class DomainError extends Error {
  abstract readonly code: string;
  /** Optional structured data the client may act on; it is sent as `error.details` and must be safe to show to the caller. */
  readonly details?: Record<string, unknown>;

  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

export class ValidationError extends DomainError {
  readonly code = 'validation_error';
}

export class NotFoundError extends DomainError {
  readonly code = 'not_found';

  constructor(entity: string, id?: string) {
    super(id ? `${entity} ${id} not found` : `${entity} not found`);
  }
}

export class ConflictError extends DomainError {
  readonly code = 'conflict';
}

export class BusinessRuleError extends DomainError {
  readonly code = 'business_rule_violation';
}

export class UnauthenticatedError extends DomainError {
  readonly code = 'unauthenticated';

  constructor(message = 'Authentication required') {
    super(message);
  }
}

export class ForbiddenError extends DomainError {
  readonly code = 'forbidden';

  constructor(message = 'You do not have permission to perform this action') {
    super(message);
  }
}

/** An external provider (payment gateway, messaging, ...) failed or rejected a request. */
export class GatewayError extends DomainError {
  readonly code = 'gateway_error';
}

/** The provider was reached and refused the request (as opposed to being unreachable or rejecting our credentials). */
export class GatewayRejectedError extends GatewayError {}

/** The payment cannot be refunded through the gateway (e.g. boleto, or an order paid outside it): a manual refund can still be recorded. */
export class RefundNotSupportedError extends DomainError {
  readonly code = 'refund_not_supported';
}

/**
 * The tenant was suspended by the platform: its dashboard API is closed (except billing status) until it is reinstated.
 * `details` carries the (sanitized) reason the platform admin wrote and when it happened.
 */
export class TenantSuspendedError extends DomainError {
  readonly code = 'tenant_suspended';
  override readonly details: { reason: string | null; suspendedAt: string | null };

  constructor(details: { reason?: string | null; suspendedAt?: Date | string | null } = {}, message = 'This account is suspended. Contact support.') {
    super(message);
    const at = details.suspendedAt instanceof Date ? details.suspendedAt.toISOString() : (details.suspendedAt ?? null);
    this.details = { reason: details.reason ?? null, suspendedAt: at };
  }
}

/** The tenant's current plan does not allow this (e.g. one more store or team member). */
export class PlanLimitError extends DomainError {
  readonly code = 'plan_limit_reached';
}

/** A platform admin asked for something that needs Stripe (a paid plan, a price change) but billing is not configured. */
export class BillingNotConfiguredError extends DomainError {
  readonly code = 'billing_not_configured';
}

/** A protective dependency (e.g. the rate limit store) is down and the action is refused rather than left unchecked. */
export class UnavailableError extends DomainError {
  readonly code = 'service_unavailable';
}

/** The caller exceeded an allowance; `retryAfterSeconds` becomes the `Retry-After` header. */
export class RateLimitedError extends DomainError {
  readonly code = 'rate_limited';

  constructor(
    message: string,
    readonly retryAfterSeconds: number,
  ) {
    super(message);
  }
}
