import { Global, Module } from '@nestjs/common';
import { TENANT_TRANSACTION_RUNNER, type TenantTransactionRunner } from '../../shared/application/tenant-transaction-runner.port';
import { IdentityModule } from '../identity/identity.module';
import { AUDIT_LOGGER, AUDIT_LOG_READER, ExportAuditLogs, ListAuditLogs, type AuditLogReader, type AuditLogger } from './application/audit';
import { AuditLogsController } from './infrastructure/audit-logs.controller';
import { DrizzleAuditLogReader, DrizzleAuditLogger } from './infrastructure/drizzle-audit';

/** Global: every module's use cases take `AUDIT_LOGGER` and write inside their own transaction. */
@Global()
@Module({
  imports: [IdentityModule],
  controllers: [AuditLogsController],
  providers: [
    { provide: AUDIT_LOGGER, useClass: DrizzleAuditLogger },
    { provide: AUDIT_LOG_READER, useClass: DrizzleAuditLogReader },
    {
      provide: ListAuditLogs,
      inject: [TENANT_TRANSACTION_RUNNER, AUDIT_LOG_READER],
      useFactory: (runner: TenantTransactionRunner, reader: AuditLogReader) => new ListAuditLogs(runner, reader),
    },
    {
      provide: ExportAuditLogs,
      inject: [TENANT_TRANSACTION_RUNNER, AUDIT_LOG_READER, AUDIT_LOGGER],
      useFactory: (runner: TenantTransactionRunner, reader: AuditLogReader, audit: AuditLogger) => new ExportAuditLogs(runner, reader, audit),
    },
  ],
  exports: [AUDIT_LOGGER, AUDIT_LOG_READER],
})
export class AuditModule {}
