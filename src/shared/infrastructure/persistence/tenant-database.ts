import { AsyncLocalStorage } from 'node:async_hooks';
import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { TenantTransactionRunner } from '../../application/tenant-transaction-runner.port';
import { assertUuid } from '../../domain/validation';
import type * as schema from './schema';

export type Database = NodePgDatabase<typeof schema>;
export type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];

export const DATABASE = Symbol('DATABASE');

interface Scope {
  tenantId?: string;
  userId?: string;
  system?: boolean;
}

interface ActiveScope {
  scope: Scope;
  tx: Tx;
}

const sameScope = (a: Scope, b: Scope) =>
  a.tenantId === b.tenantId && a.userId === b.userId && Boolean(a.system) === Boolean(b.system);

@Injectable()
export class TenantDatabase implements TenantTransactionRunner {
  private readonly active = new AsyncLocalStorage<ActiveScope>();

  constructor(@Inject(DATABASE) private readonly db: Database) {}

  /** The transaction of the current scope. Throws when used outside a scope, so queries are never unscoped. */
  get tx(): Tx {
    const current = this.active.getStore();
    if (!current) throw new Error('No active transaction scope');
    return current.tx;
  }

  run<T>(tenantId: string, work: () => Promise<T>): Promise<T> {
    assertUuid(tenantId, 'tenantId');
    return this.scoped({ tenantId }, work);
  }

  runAsUser<T>(userId: string, work: () => Promise<T>): Promise<T> {
    assertUuid(userId, 'userId');
    return this.scoped({ userId }, work);
  }

  runAsSystem<T>(work: () => Promise<T>): Promise<T> {
    return this.scoped({ system: true }, work);
  }

  /**
   * For reads of platform-level data every scope may see (the plan catalog): joins the active scope, or opens a system
   * one when there is none, so a cache refill never trips over "nested transaction with a different scope".
   */
  inAnyScope<T>(work: () => Promise<T>): Promise<T> {
    return this.active.getStore() ? work() : this.runAsSystem(work);
  }

  private async scoped<T>(scope: Scope, work: () => Promise<T>): Promise<T> {
    const current = this.active.getStore();
    if (current) {
      if (!sameScope(current.scope, scope)) throw new Error('Nested transaction with a different scope');
      return work();
    }

    return this.db.transaction(async (tx) => {
      await tx.execute(
        sql`select set_config('app.tenant_id', ${scope.tenantId ?? ''}, true),
                   set_config('app.user_id', ${scope.userId ?? ''}, true),
                   set_config('app.system', ${scope.system ? 'on' : 'off'}, true)`,
      );
      return this.active.run({ scope, tx }, work);
    });
  }
}
