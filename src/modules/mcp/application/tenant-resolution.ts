import type { Role } from '../../../shared/domain/access';
import { assertUuid } from '../../../shared/domain/validation';
import type { GetMe, ResolveTenantAccess } from '../../identity/application/account-use-cases';
import type { User } from '../../identity/domain/identity';
import { McpToolError } from '../domain/tool-error';

export interface CompanyView {
  id: string;
  name: string;
  role: Role;
  aiAccessEnabled: boolean;
}

export interface ResolvedCompany extends CompanyView {
  suspension: { reason: string | null; suspendedAt: string | null } | null;
}

/**
 * Decides which company a tool call acts in. The OAuth token identifies a USER, never a company: the memberships are read
 * from the database on every call, so a removed member or a changed role takes effect immediately, and a `tenantId` that is
 * not one of the caller's own companies is indistinguishable from one that does not exist.
 */
export class ResolveMcpTenant {
  constructor(
    private readonly me: GetMe,
    private readonly access: ResolveTenantAccess,
  ) {}

  async listCompanies(user: User): Promise<CompanyView[]> {
    const tenants = await this.me.listTenants(user.id);
    return tenants.map((tenant) => ({ id: tenant.tenantId, name: tenant.tenantName, role: tenant.role, aiAccessEnabled: tenant.aiAccessEnabled === true }));
  }

  async resolve(user: User, requestedTenantId?: string): Promise<ResolvedCompany> {
    if (requestedTenantId !== undefined) assertUuid(requestedTenantId, 'tenantId');
    const companies = await this.listCompanies(user);
    let chosen: CompanyView | undefined;
    if (requestedTenantId !== undefined) {
      chosen = companies.find((company) => company.id.toLowerCase() === requestedTenantId.toLowerCase());
      if (!chosen) throw new McpToolError('tenant_not_found', 'You are not a member of that company, or it does not exist. Call list_tenants to see yours.');
    } else if (companies.length === 0) {
      throw new McpToolError('no_company', 'Your account does not belong to any company yet. Create or join one in the dashboard first.');
    } else if (companies.length > 1) {
      throw new McpToolError('tenant_required', 'You belong to several companies: pass `tenantId` with one of them.', {
        companies: companies.map(({ id, name, role }) => ({ id, name, role })),
      });
    } else {
      chosen = companies[0]!;
    }

    // The role and the state are read again, together, in the company's own scope: this is what every decision uses
    const access = await this.access.execute(user.id, chosen.id);
    return {
      id: chosen.id,
      name: chosen.name,
      role: access.role,
      aiAccessEnabled: access.aiAccessEnabled,
      suspension: access.tenantStatus === 'suspended' ? { reason: access.suspension?.reason ?? null, suspendedAt: access.suspension?.suspendedAt?.toISOString() ?? null } : null,
    };
  }
}
