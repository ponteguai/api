export interface StaffAlert {
  title: string;
  /** Plain-text lines; they are escaped when rendered. */
  lines: string[];
  /** Dashboard path the e-mail links to, e.g. `/order-requests`. */
  actionPath?: string;
  actionLabel?: string;
}

/**
 * Tells a tenant's owners and admins that something needs attention.
 * Fire and forget: implementations never reject, and callers must not wait for them.
 */
export interface StaffAlerts {
  notify(tenantId: string, alert: StaffAlert): Promise<void>;
}

export const STAFF_ALERTS = Symbol('StaffAlerts');
