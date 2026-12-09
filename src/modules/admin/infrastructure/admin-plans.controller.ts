import { Body, Controller, Get, Headers, HttpCode, Inject, Param, Patch, Post, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { AdminRateLimitGuard } from '../../../shared/infrastructure/http/rate-limit';
import { sendPage } from '../../../shared/infrastructure/http/paginated';
import { parseInput } from '../../../shared/infrastructure/http/parse-input';
import {
  ArchiveAdminPlan,
  ChangeAdminPlanPrice,
  CreateAdminPlan,
  GetAdminPlan,
  ListAdminPlans,
  UnarchiveAdminPlan,
  UpdateAdminPlan,
  parseIdempotencyKey,
} from '../../billing/application/plan-admin-use-cases';
import { changePriceSchema, createPlanSchema, updatePlanSchema } from '../../billing/domain/plans';
import { PlatformAdminGuard } from './platform-admin.guard';

export const createPlanBody = createPlanSchema;
export const updatePlanBody = updatePlanSchema;
export const changePriceBody = changePriceSchema;

/** Subscription plans (platform admin only). Plans are archived, never deleted: subscribers must always resolve to a plan. */
@Controller('admin/billing/plans')
@UseGuards(AdminRateLimitGuard, PlatformAdminGuard)
export class AdminPlansController {
  constructor(
    @Inject(ListAdminPlans) private readonly list: ListAdminPlans,
    @Inject(GetAdminPlan) private readonly get: GetAdminPlan,
    @Inject(CreateAdminPlan) private readonly create: CreateAdminPlan,
    @Inject(UpdateAdminPlan) private readonly update: UpdateAdminPlan,
    @Inject(ChangeAdminPlanPrice) private readonly changePrice: ChangeAdminPlanPrice,
    @Inject(ArchiveAdminPlan) private readonly archive: ArchiveAdminPlan,
    @Inject(UnarchiveAdminPlan) private readonly unarchive: UnarchiveAdminPlan,
  ) {}

  @Get()
  async listPlans(@Res({ passthrough: true }) response: Response) {
    return sendPage(response, await this.list.execute());
  }

  @Get(':planId')
  getPlan(@Param('planId') planId: string) {
    return this.get.execute(planId);
  }

  @Post()
  @HttpCode(201)
  async createPlan(@Body() body: unknown, @Headers('idempotency-key') idempotencyKey: string | undefined, @Res({ passthrough: true }) response: Response) {
    const result = await this.create.execute(parseInput(createPlanBody, body), parseIdempotencyKey(idempotencyKey));
    if (result.replayed) response.setHeader('Idempotent-Replayed', 'true');
    return result.plan;
  }

  @Patch(':planId')
  updatePlan(@Param('planId') planId: string, @Body() body: unknown) {
    return this.update.execute(planId, parseInput(updatePlanBody, body));
  }

  @Post(':planId/price')
  @HttpCode(200)
  changePlanPrice(@Param('planId') planId: string, @Body() body: unknown) {
    return this.changePrice.execute(planId, parseInput(changePriceBody, body));
  }

  @Post(':planId/archive')
  @HttpCode(200)
  archivePlan(@Param('planId') planId: string) {
    return this.archive.execute(planId);
  }

  @Post(':planId/unarchive')
  @HttpCode(200)
  unarchivePlan(@Param('planId') planId: string) {
    return this.unarchive.execute(planId);
  }
}
