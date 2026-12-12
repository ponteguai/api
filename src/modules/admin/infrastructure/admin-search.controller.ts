import { Controller, Get, Inject, Query, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { AdminRateLimitGuard } from '../../../shared/infrastructure/http/rate-limit';
import { parseInput } from '../../../shared/infrastructure/http/parse-input';
import { ADMIN_SEARCH_MAX_LENGTH, ADMIN_SEARCH_MIN_LENGTH, SearchAdmin } from '../application/admin-search';
import { PlatformAdminGuard } from './platform-admin.guard';

export const adminSearchQuery = z.object({ q: z.string().min(ADMIN_SEARCH_MIN_LENGTH).max(ADMIN_SEARCH_MAX_LENGTH) });

/** Support's global search across tenants (same guards as the rest of `/v1/admin`). */
@Controller('admin')
@UseGuards(AdminRateLimitGuard, PlatformAdminGuard)
export class AdminSearchController {
  constructor(@Inject(SearchAdmin) private readonly searchAdmin: SearchAdmin) {}

  @Get('search')
  search(@Query() query: unknown) {
    return this.searchAdmin.execute(parseInput(adminSearchQuery, query));
  }
}
