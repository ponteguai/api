import { Controller, Get, Header, Inject, Query, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { parseInput } from '../../../shared/infrastructure/http/parse-input';
import { Permission, TenantId } from '../../identity/infrastructure/auth-context';
import { TenantAccessGuard } from '../../identity/infrastructure/auth.guards';
import { GetAgentFunnel } from '../application/get-agent-funnel';

/** `from` and `to` are São Paulo calendar days (`YYYY-MM-DD`, both included); the use case checks the calendar and the range. */
export const agentFunnelQuery = z.object({
  from: z.string().max(10).optional(),
  to: z.string().max(10).optional(),
  storeId: z.string().max(36).optional(),
});

@Controller('analytics')
@UseGuards(TenantAccessGuard)
export class AnalyticsController {
  constructor(@Inject(GetAgentFunnel) private readonly agentFunnel: GetAgentFunnel) {}

  // Conversation -> order -> payment funnel per WhatsApp agent
  @Get('agents')
  @Permission('read')
  @Header('Cache-Control', 'no-store')
  agents(@TenantId() tenantId: string, @Query() query: unknown) {
    return this.agentFunnel.execute(tenantId, parseInput(agentFunnelQuery, query));
  }
}
