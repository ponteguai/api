import type { RateLimitStore } from '../../../shared/application/rate-limit-store.port';
import { RateLimiter } from '../../../shared/infrastructure/http/rate-limit';
import type { McpLimitDecision, McpRateLimits } from '../application/tool-service';

export const MCP_READS_PER_MINUTE = 120;
export const MCP_WRITES_PER_MINUTE = 30;

/**
 * Tool-call allowances per user and company, counted in the shared store (Redis when configured). Reads fail OPEN when the
 * counter store is down (they only look); writes fail CLOSED (an AI client in a loop must not be able to rewrite a shop
 * unchecked because Redis is down).
 */
export class StoreMcpRateLimits implements McpRateLimits {
  private readonly reads: RateLimiter;
  private readonly writes: RateLimiter;

  constructor(store: RateLimitStore, options: { readsPerMinute?: number; writesPerMinute?: number } = {}) {
    this.reads = new RateLimiter(store, { name: 'mcp-read', limit: options.readsPerMinute ?? MCP_READS_PER_MINUTE, windowMs: 60_000, onStoreError: 'open' });
    this.writes = new RateLimiter(store, { name: 'mcp-write', limit: options.writesPerMinute ?? MCP_WRITES_PER_MINUTE, windowMs: 60_000, onStoreError: 'closed' });
  }

  consume(mode: 'read' | 'write', subject: string): Promise<McpLimitDecision> {
    return (mode === 'write' ? this.writes : this.reads).consume(subject);
  }
}
