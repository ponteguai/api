import { Body, Controller, Get, Inject, Param, Patch, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { NotFoundError } from '../../../shared/domain/errors';
import { ENV, type Env } from '../../../shared/infrastructure/config/env';
import { parseInput } from '../../../shared/infrastructure/http/parse-input';
import { Permission, TenantId } from '../../identity/infrastructure/auth-context';
import { TenantAccessGuard } from '../../identity/infrastructure/auth.guards';
import { GetAiAccess, SetAiAccess, type AiAccess } from '../application/ai-access';

export const aiAccessBody = z.object({ enabled: z.boolean() }).strict();

export interface AiAccessView {
  enabled: boolean;
  updatedAt: Date | null;
  /** The platform-wide switch and the address AI clients connect to; `url` is null while the platform has the MCP server off. */
  mcp: { available: boolean; url: string | null };
}

/** The owner's opt-in of the company to AI clients (the authenticated MCP server). Owner only: `ai_access:manage`. */
@Controller('tenants/:tenantId/ai-access')
@UseGuards(TenantAccessGuard)
@Permission('ai_access:manage')
export class AiAccessController {
  constructor(
    @Inject(GetAiAccess) private readonly get: GetAiAccess,
    @Inject(SetAiAccess) private readonly set: SetAiAccess,
    @Inject(ENV) private readonly env: Env,
  ) {}

  @Get()
  async read(@TenantId() tenantId: string, @Param('tenantId') param: string): Promise<AiAccessView> {
    return this.view(await this.get.execute(this.own(tenantId, param)));
  }

  @Patch()
  async write(@TenantId() tenantId: string, @Param('tenantId') param: string, @Body() body: unknown): Promise<AiAccessView> {
    return this.view(await this.set.execute(this.own(tenantId, param), parseInput(aiAccessBody, body)));
  }

  /** The path names the tenant, but the caller is only ever in the one of `x-tenant-id`: anything else does not exist for them. */
  private own(tenantId: string, param: string): string {
    if (tenantId.toLowerCase() !== param.toLowerCase()) throw new NotFoundError('Tenant', param);
    return tenantId;
  }

  private view(access: AiAccess): AiAccessView {
    const available = this.env.MCP_ENABLED === 'true';
    return { enabled: access.enabled, updatedAt: access.updatedAt, mcp: { available, url: available ? (this.env.MCP_RESOURCE_URL ?? null) : null } };
  }
}
