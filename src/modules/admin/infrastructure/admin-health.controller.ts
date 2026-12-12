import { Controller, Get, Header, HttpCode, Inject, Param, Post, UseGuards } from '@nestjs/common';
import { AdminRateLimitGuard } from '../../../shared/infrastructure/http/rate-limit';
import { CheckIntegration, GetPlatformHealth } from '../application/admin-health';
import { PlatformAdminGuard } from './platform-admin.guard';

/** Platform health for the back-office: configuration, last success / last error per integration, versions, migrations. */
@Controller('admin/health')
@UseGuards(AdminRateLimitGuard, PlatformAdminGuard)
export class AdminHealthController {
  constructor(
    @Inject(GetPlatformHealth) private readonly health: GetPlatformHealth,
    @Inject(CheckIntegration) private readonly check: CheckIntegration,
  ) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  getHealth() {
    return this.health.execute();
  }

  @Post('check/:integration')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  checkIntegration(@Param('integration') integration: string) {
    return this.check.execute(integration);
  }
}
