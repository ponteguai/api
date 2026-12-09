export interface TenantTransactionRunner {
  /**
   * Runs `work` inside a database transaction scoped to `tenantId`.
   * Every query executed by repositories during `work` is subject to the tenant's row-level security.
   */
  run<T>(tenantId: string, work: () => Promise<T>): Promise<T>;

  /** Scope of a single user: lets them read their own memberships and tenants across tenants. */
  runAsUser<T>(userId: string, work: () => Promise<T>): Promise<T>;

  /**
   * Privileged scope for flows that legitimately cross tenants (identity sync, invitation lookup by token).
   * Keep its use confined to the identity module.
   */
  runAsSystem<T>(work: () => Promise<T>): Promise<T>;
}

export const TENANT_TRANSACTION_RUNNER = Symbol('TenantTransactionRunner');
