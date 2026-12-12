import { Body, Controller, Get, HttpCode, Inject, Param, Post, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { AdminRateLimitGuard } from '../../../shared/infrastructure/http/rate-limit';
import { sendPage } from '../../../shared/infrastructure/http/paginated';
import { parseInput } from '../../../shared/infrastructure/http/parse-input';
import { CurrentUser } from '../../identity/infrastructure/auth-context';
import type { User } from '../../identity/domain/identity';
import {
  GetAdminOverview,
  GetAdminTenant,
  ListAdminAiJobs,
  ListAdminAuditLogs,
  ListAdminDomains,
  ListAdminFeePeriods,
  ListAdminRefunds,
  ListAdminTenants,
  RetryAdminAiJob,
  SuspendTenant,
  UnsuspendTenant,
} from '../application/admin';
import { GetTenantDeletion, RequestTenantDeletion } from '../application/tenant-deletion';
import { ResolveStuckRefund } from '../../payments/application/refund-use-cases';
import { toRefundView } from '../../payments/infrastructure/refunds.controller';
import { PlatformAdminGuard } from './platform-admin.guard';

const page = { limit: z.string().max(5).optional(), offset: z.string().max(9).optional() };
export const adminTenantsQuery = z.object({ q: z.string().max(100).optional(), status: z.string().max(20).optional(), plan: z.string().max(40).optional(), ...page });
export const adminAuditQuery = z.object({
  tenantId: z.string().max(36).optional(),
  actor: z.string().max(100).optional(),
  actorType: z.string().max(20).optional(),
  action: z.string().max(80).optional(),
  entityType: z.string().max(40).optional(),
  entityId: z.string().max(100).optional(),
  storeId: z.string().max(36).optional(),
  from: z.string().max(40).optional(),
  to: z.string().max(40).optional(),
  ...page,
});
export const adminAiJobsQuery = z.object({ status: z.string().max(10).optional(), ...page });
export const adminStatusQuery = z.object({ status: z.string().max(20).optional(), ...page });
export const suspensionBody = z.object({ reason: z.string() }).strict();
export const deleteTenantBody = z.object({ confirmName: z.string().max(200) }).strict();
export const resolveRefundBody = z.object({ outcome: z.string(), note: z.string() }).strict();

/** The SaaS owner's back-office. No tenant header, no impersonation: aggregates, lists, the suspension switch and tenant deletion. */
@Controller('admin')
@UseGuards(AdminRateLimitGuard, PlatformAdminGuard)
export class AdminController {
  constructor(
    @Inject(GetAdminOverview) private readonly overview: GetAdminOverview,
    @Inject(ListAdminTenants) private readonly tenants: ListAdminTenants,
    @Inject(GetAdminTenant) private readonly tenant: GetAdminTenant,
    @Inject(SuspendTenant) private readonly suspend: SuspendTenant,
    @Inject(UnsuspendTenant) private readonly unsuspend: UnsuspendTenant,
    @Inject(ListAdminAuditLogs) private readonly audit: ListAdminAuditLogs,
    @Inject(ListAdminAiJobs) private readonly aiJobs: ListAdminAiJobs,
    @Inject(RetryAdminAiJob) private readonly retry: RetryAdminAiJob,
    @Inject(ListAdminDomains) private readonly domains: ListAdminDomains,
    @Inject(ListAdminFeePeriods) private readonly feePeriods: ListAdminFeePeriods,
    @Inject(ListAdminRefunds) private readonly refunds: ListAdminRefunds,
    @Inject(ResolveStuckRefund) private readonly resolveRefund: ResolveStuckRefund,
    @Inject(RequestTenantDeletion) private readonly requestDeletion: RequestTenantDeletion,
    @Inject(GetTenantDeletion) private readonly deletion: GetTenantDeletion,
  ) {}

  @Get('overview')
  getOverview() {
    return this.overview.execute();
  }

  @Get('tenants')
  async listTenants(@Query() query: unknown, @Res({ passthrough: true }) response: Response) {
    return sendPage(response, await this.tenants.execute(parseInput(adminTenantsQuery, query)));
  }

  @Get('tenants/:tenantId')
  getTenant(@Param('tenantId') tenantId: string) {
    return this.tenant.execute(tenantId);
  }

  @Post('tenants/:tenantId/suspend')
  @HttpCode(200)
  suspendTenant(@Param('tenantId') tenantId: string, @CurrentUser() admin: User, @Body() body: unknown) {
    return this.suspend.execute(tenantId, admin.clerkUserId, parseInput(suspensionBody, body));
  }

  @Post('tenants/:tenantId/unsuspend')
  @HttpCode(200)
  unsuspendTenant(@Param('tenantId') tenantId: string, @Body() body: unknown) {
    return this.unsuspend.execute(tenantId, parseInput(suspensionBody, body));
  }

  @Post('tenants/:tenantId/delete')
  @HttpCode(202)
  deleteTenant(@Param('tenantId') tenantId: string, @CurrentUser() admin: User, @Body() body: unknown) {
    return this.requestDeletion.execute(tenantId, admin.clerkUserId, parseInput(deleteTenantBody, body));
  }

  @Get('tenants/:tenantId/deletion')
  getTenantDeletion(@Param('tenantId') tenantId: string) {
    return this.deletion.execute(tenantId);
  }

  @Get('audit-logs')
  async listAudit(@Query() query: unknown, @Res({ passthrough: true }) response: Response) {
    return sendPage(response, await this.audit.execute(parseInput(adminAuditQuery, query)));
  }

  @Get('ai-jobs')
  async listAiJobs(@Query() query: unknown, @Res({ passthrough: true }) response: Response) {
    return sendPage(response, await this.aiJobs.execute(parseInput(adminAiJobsQuery, query)));
  }

  @Post('ai-jobs/:jobId/retry')
  @HttpCode(200)
  retryAiJob(@Param('jobId') jobId: string) {
    return this.retry.execute(jobId);
  }

  @Get('domains')
  async listDomains(@Query() query: unknown, @Res({ passthrough: true }) response: Response) {
    return sendPage(response, await this.domains.execute(parseInput(adminStatusQuery, query)));
  }

  @Get('billing/fee-periods')
  async listFeePeriods(@Query() query: unknown, @Res({ passthrough: true }) response: Response) {
    return sendPage(response, await this.feePeriods.execute(parseInput(adminStatusQuery, query)));
  }

  @Get('refunds')
  async listRefunds(@Query() query: unknown, @Res({ passthrough: true }) response: Response) {
    return sendPage(response, await this.refunds.execute(parseInput(adminStatusQuery, query)));
  }

  @Post('refunds/:refundId/resolve')
  @HttpCode(200)
  async resolve(@Param('refundId') refundId: string, @Body() body: unknown, @Res({ passthrough: true }) response: Response) {
    const result = await this.resolveRefund.execute(refundId, parseInput(resolveRefundBody, body));
    if (result.replayed) response.setHeader('Idempotent-Replayed', 'true');
    return { ...toRefundView(result.refund), tenantId: result.refund.tenantId };
  }
}
