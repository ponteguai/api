import type { TenantTransactionRunner } from '../../../shared/application/tenant-transaction-runner.port';
import { NotFoundError, ValidationError } from '../../../shared/domain/errors';
import { assertUuid } from '../../../shared/domain/validation';
import { NO_AUDIT, type AuditLogger } from '../../audit/application/audit';
import { AUDIT_ACTIONS } from '../../audit/domain/audit';
import type { TenantRepository } from './ports';

export interface AiAccess {
  /** Whether AI clients (the authenticated MCP server) may act for the company. Off until the owner turns it on. */
  enabled: boolean;
  updatedAt: Date | null;
}

export class GetAiAccess {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly tenants: TenantRepository,
  ) {}

  async execute(tenantId: string): Promise<AiAccess> {
    const found = await this.runner.run(tenantId, () => this.tenants.findAiAccess(tenantId));
    if (!found) throw new NotFoundError('Tenant', tenantId);
    return found;
  }
}

/** The owner's switch: AI clients can only act for a company whose owner turned this on. Audited with before and after. */
export class SetAiAccess {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly tenants: TenantRepository,
    private readonly now: () => Date = () => new Date(),
    private readonly audit: AuditLogger = NO_AUDIT,
  ) {}

  async execute(tenantId: string, input: { enabled: unknown }): Promise<AiAccess> {
    assertUuid(tenantId, 'tenantId');
    if (typeof input.enabled !== 'boolean') throw new ValidationError('enabled must be true or false');
    const enabled = input.enabled;
    return this.runner.run(tenantId, async () => {
      const before = await this.tenants.findAiAccess(tenantId);
      if (!before) throw new NotFoundError('Tenant', tenantId);
      const now = this.now();
      await this.tenants.setAiAccess(tenantId, enabled, now);
      await this.audit.record({
        tenantId,
        action: AUDIT_ACTIONS.tenantAiAccessChanged,
        entityType: 'tenant',
        entityId: tenantId,
        summary: enabled ? 'AI access enabled for this company' : 'AI access disabled for this company',
        changes: { aiAccessEnabled: { before: before.enabled, after: enabled } },
      });
      return { enabled, updatedAt: now };
    });
  }
}
