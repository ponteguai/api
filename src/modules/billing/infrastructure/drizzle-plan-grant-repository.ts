import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, isNull } from 'drizzle-orm';
import { ConflictError } from '../../../shared/domain/errors';
import { isUniqueViolation } from '../../../shared/infrastructure/persistence/pg-errors';
import * as schema from '../../../shared/infrastructure/persistence/schema';
import { TenantDatabase } from '../../../shared/infrastructure/persistence/tenant-database';
import type { PlanGrantRepository } from '../application/ports';
import type { PlanGrant } from '../domain/plan-grant';

const { planGrants } = schema;

@Injectable()
export class DrizzlePlanGrantRepository implements PlanGrantRepository {
  constructor(@Inject(TenantDatabase) private readonly db: TenantDatabase) {}

  async findOpen(tenantId: string): Promise<PlanGrant | null> {
    const [row] = await this.db.tx
      .select()
      .from(planGrants)
      .where(and(eq(planGrants.tenantId, tenantId), isNull(planGrants.revokedAt)))
      .limit(1);
    return row ?? null;
  }

  async list(tenantId: string, limit: number): Promise<PlanGrant[]> {
    return this.db.tx.select().from(planGrants).where(eq(planGrants.tenantId, tenantId)).orderBy(desc(planGrants.createdAt), desc(planGrants.id)).limit(limit);
  }

  async insert(grant: PlanGrant): Promise<void> {
    try {
      await this.db.tx.insert(planGrants).values({ ...grant });
    } catch (error) {
      if (isUniqueViolation(error)) throw new ConflictError('the tenant already has an open plan grant: try again');
      throw error;
    }
  }

  async close(id: string, at: Date, by: string): Promise<boolean> {
    const rows = await this.db.tx
      .update(planGrants)
      .set({ revokedAt: at, revokedBy: by })
      .where(and(eq(planGrants.id, id), isNull(planGrants.revokedAt)))
      .returning({ id: planGrants.id });
    return rows.length > 0;
  }
}
