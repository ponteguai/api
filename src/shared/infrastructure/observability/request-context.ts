import { AsyncLocalStorage } from 'node:async_hooks';

export interface RequestContext {
  requestId: string;
  tenantId?: string;
  userId?: string;
  /** Who is calling, for the audit trail: set by the auth guards (users, platform admins, AI clients through the MCP server) and webhook controllers. */
  actor?: { type: 'user' | 'platform_admin' | 'system' | 'webhook' | 'mcp'; id: string | null; label: string | null };
  /** The MCP tool being run, so the audit entries it causes can say so. Set per tool call (see `runWithTool`). */
  tool?: string;
  ip?: string;
  userAgent?: string;
}

/** Follows a request through every await, so logs and error reports can carry its id without passing it around. */
export const requestContext = new AsyncLocalStorage<RequestContext>();

export const currentRequestId = (): string | undefined => requestContext.getStore()?.requestId;

/** Records who is acting on the current request (read by the audit logger). No-op outside a request. */
export function bindRequestActor(actor: NonNullable<RequestContext['actor']>): void {
  const store = requestContext.getStore();
  if (store) store.actor = actor;
}

/** Called by the auth guards once the caller is known, so later log lines of the same request carry who it was. */
export function bindRequestIdentity(identity: { tenantId?: string; userId?: string }): void {
  const store = requestContext.getStore();
  if (!store) return;
  if (identity.tenantId) store.tenantId = identity.tenantId;
  if (identity.userId) store.userId = identity.userId;
}

/**
 * Runs `work` with the MCP tool it belongs to in the request context. A request may carry several tool calls (JSON-RPC
 * batches) running at once, so each gets its own copy of the context instead of changing the shared one.
 */
export function runWithTool<T>(tool: string, work: () => Promise<T>): Promise<T> {
  const store = requestContext.getStore();
  return store ? requestContext.run({ ...store, tool }, work) : work();
}
