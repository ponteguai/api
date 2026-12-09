import { Controller, Get, Header, Inject, UseGuards } from '@nestjs/common';
import { TENANT_TRANSACTION_RUNNER, type TenantTransactionRunner } from '../../../shared/application/tenant-transaction-runner.port';
import { TenantId } from '../../identity/infrastructure/auth-context';
import { TenantAccessGuard } from '../../identity/infrastructure/auth.guards';
import { SUMMARY_READER, type SummaryReader } from '../application/ports';

@Controller('dashboard')
@UseGuards(TenantAccessGuard)
export class DashboardController {
  constructor(
    @Inject(TENANT_TRANSACTION_RUNNER) private readonly runner: TenantTransactionRunner,
    @Inject(SUMMARY_READER) private readonly reader: SummaryReader,
  ) {}

  // Counters and revenue for the home screen of the panel
  @Get('summary')
  @Header('Cache-Control', 'no-store')
  summary(@TenantId() tenantId: string) {
    return this.runner.run(tenantId, () => this.reader.read());
  }
}
