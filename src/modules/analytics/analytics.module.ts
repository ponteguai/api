import { Module } from '@nestjs/common';
import { TENANT_TRANSACTION_RUNNER, type TenantTransactionRunner } from '../../shared/application/tenant-transaction-runner.port';
import { IdentityModule } from '../identity/identity.module';
import { AGENT_FUNNEL_READER, GetAgentFunnel, type AgentFunnelReader } from './application/get-agent-funnel';
import { AnalyticsController } from './infrastructure/analytics.controller';
import { DrizzleAgentFunnelReader } from './infrastructure/drizzle-agent-funnel.reader';

@Module({
  imports: [IdentityModule],
  controllers: [AnalyticsController],
  providers: [
    { provide: AGENT_FUNNEL_READER, useClass: DrizzleAgentFunnelReader },
    {
      provide: GetAgentFunnel,
      inject: [TENANT_TRANSACTION_RUNNER, AGENT_FUNNEL_READER],
      useFactory: (runner: TenantTransactionRunner, reader: AgentFunnelReader) => new GetAgentFunnel(runner, reader),
    },
  ],
})
export class AnalyticsModule {}
