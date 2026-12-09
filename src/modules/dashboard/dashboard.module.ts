import { Module } from '@nestjs/common';
import { IdentityModule } from '../identity/identity.module';
import { SUMMARY_READER } from './application/ports';
import { AdminOpenApiController } from './infrastructure/admin-openapi.controller';
import { DashboardController } from './infrastructure/dashboard.controller';
import { DrizzleSummaryReader } from './infrastructure/drizzle-summary.reader';

@Module({
  imports: [IdentityModule],
  controllers: [DashboardController, AdminOpenApiController],
  providers: [{ provide: SUMMARY_READER, useClass: DrizzleSummaryReader }],
})
export class DashboardModule {}
