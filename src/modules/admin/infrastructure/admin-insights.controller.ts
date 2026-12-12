import { Controller, Get, Inject, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { TOTAL_COUNT_HEADER } from '../../../shared/domain/pagination';
import { AdminRateLimitGuard } from '../../../shared/infrastructure/http/rate-limit';
import { sendPage } from '../../../shared/infrastructure/http/paginated';
import { parseInput } from '../../../shared/infrastructure/http/parse-input';
import { GetAdminAiUsage, ListAdminChannels } from '../application/admin-insights';
import { PlatformAdminGuard } from './platform-admin.guard';

const page = { limit: z.string().max(5).optional(), offset: z.string().max(9).optional() };
export const adminChannelsQuery = z.object({ status: z.string().max(20).optional(), attention: z.string().max(5).optional(), q: z.string().max(100).optional(), ...page });
export const adminAiUsageQuery = z.object({ month: z.string().max(7).optional(), ...page });

/** Platform-wide views of the WhatsApp channels and of the AI usage per tenant (platform admin only). */
@Controller('admin')
@UseGuards(AdminRateLimitGuard, PlatformAdminGuard)
export class AdminInsightsController {
  constructor(
    @Inject(ListAdminChannels) private readonly channels: ListAdminChannels,
    @Inject(GetAdminAiUsage) private readonly aiUsage: GetAdminAiUsage,
  ) {}

  @Get('channels')
  async listChannels(@Query() query: unknown, @Res({ passthrough: true }) response: Response) {
    return sendPage(response, await this.channels.execute(parseInput(adminChannelsQuery, query)));
  }

  @Get('ai-usage')
  async getAiUsage(@Query() query: unknown, @Res({ passthrough: true }) response: Response) {
    const { total, ...usage } = await this.aiUsage.execute(parseInput(adminAiUsageQuery, query));
    response.setHeader(TOTAL_COUNT_HEADER, String(total));
    return usage;
  }
}
