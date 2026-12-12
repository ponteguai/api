import { Body, Controller, Get, HttpCode, Inject, Param, Post, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { AdminRateLimitGuard } from '../../../shared/infrastructure/http/rate-limit';
import { parseInput } from '../../../shared/infrastructure/http/parse-input';
import { CurrentUser } from '../../identity/infrastructure/auth-context';
import type { User } from '../../identity/domain/identity';
import { GetTenantPlanGrants, GrantPlan, RevokePlanGrant } from '../application/plan-grants';
import { PlatformAdminGuard } from './platform-admin.guard';

export const grantPlanBody = z
  .object({
    planKey: z.string().min(1).max(60),
    reason: z.string().max(500),
    expiresAt: z.string().max(40).nullable().optional().describe('ISO date-time with a time zone; omit or null for no expiry'),
  })
  .strict();

/** Plans the platform gives a tenant without Stripe. An active grant decides the tenant's plan ahead of its subscription. */
@Controller('admin/tenants/:tenantId/plan-grant')
@UseGuards(AdminRateLimitGuard, PlatformAdminGuard)
export class AdminPlanGrantsController {
  constructor(
    @Inject(GetTenantPlanGrants) private readonly get: GetTenantPlanGrants,
    @Inject(GrantPlan) private readonly grant: GrantPlan,
    @Inject(RevokePlanGrant) private readonly revoke: RevokePlanGrant,
  ) {}

  @Get()
  getGrants(@Param('tenantId') tenantId: string) {
    return this.get.execute(tenantId);
  }

  @Post()
  @HttpCode(201)
  grantPlan(@Param('tenantId') tenantId: string, @CurrentUser() admin: User, @Body() body: unknown) {
    return this.grant.execute(tenantId, admin.clerkUserId, parseInput(grantPlanBody, body));
  }

  @Post('revoke')
  @HttpCode(200)
  revokeGrant(@Param('tenantId') tenantId: string, @CurrentUser() admin: User) {
    return this.revoke.execute(tenantId, admin.clerkUserId);
  }
}
