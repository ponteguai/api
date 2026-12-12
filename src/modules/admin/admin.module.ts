import { Logger, Module } from '@nestjs/common';
import { TENANT_TRANSACTION_RUNNER, type TenantTransactionRunner } from '../../shared/application/tenant-transaction-runner.port';
import { AUDIT_LOGGER, AUDIT_LOG_READER, type AuditLogReader, type AuditLogger } from '../audit/application/audit';
import { EntitlementsModule } from '../billing/billing.module';
import { BILLING_GATEWAY, PLAN_CATALOG, PLAN_REPOSITORY, type BillingGateway, type PlanCatalog, type PlanRepository } from '../billing/application/ports';
import {
  ArchiveAdminPlan,
  ChangeAdminPlanPrice,
  CreateAdminPlan,
  GetAdminPlan,
  ListAdminPlans,
  UnarchiveAdminPlan,
  UpdateAdminPlan,
} from '../billing/application/plan-admin-use-cases';
import { IdentityModule } from '../identity/identity.module';
import { PaymentsModule } from '../payments/payments.module';
import {
  ADMIN_READER,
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
  type AdminReader,
} from './application/admin';
import { AdminController } from './infrastructure/admin.controller';
import { AdminPlansController } from './infrastructure/admin-plans.controller';
import { AdminSearchController } from './infrastructure/admin-search.controller';
import { DrizzleAdminReader } from './infrastructure/drizzle-admin.reader';
import { DrizzleAdminSearchReader } from './infrastructure/drizzle-admin-search.reader';
import { ADMIN_SEARCH_READER, SearchAdmin, type AdminSearchReader } from './application/admin-search';
import { PlatformAdminGuard } from './infrastructure/platform-admin.guard';

type Runner = TenantTransactionRunner;

const logger = new Logger('AdminBilling');
const log = (message: string) => logger.error(message);

@Module({
  imports: [IdentityModule, EntitlementsModule, PaymentsModule],
  controllers: [AdminController, AdminPlansController, AdminSearchController],
  providers: [
    PlatformAdminGuard,
    { provide: ADMIN_READER, useClass: DrizzleAdminReader },
    { provide: ADMIN_SEARCH_READER, useClass: DrizzleAdminSearchReader },
    { provide: SearchAdmin, inject: [TENANT_TRANSACTION_RUNNER, ADMIN_SEARCH_READER], useFactory: (r: Runner, reader: AdminSearchReader) => new SearchAdmin(r, reader) },
    { provide: GetAdminOverview, inject: [TENANT_TRANSACTION_RUNNER, ADMIN_READER, PLAN_CATALOG], useFactory: (r: Runner, reader: AdminReader, catalog: PlanCatalog) => new GetAdminOverview(r, reader, catalog) },
    { provide: ListAdminTenants, inject: [TENANT_TRANSACTION_RUNNER, ADMIN_READER, PLAN_CATALOG], useFactory: (r: Runner, reader: AdminReader, catalog: PlanCatalog) => new ListAdminTenants(r, reader, catalog) },
    {
      provide: GetAdminTenant,
      inject: [TENANT_TRANSACTION_RUNNER, ADMIN_READER, AUDIT_LOG_READER, AUDIT_LOGGER, PLAN_CATALOG],
      useFactory: (r: Runner, reader: AdminReader, logs: AuditLogReader, audit: AuditLogger, catalog: PlanCatalog) => new GetAdminTenant(r, reader, logs, audit, catalog),
    },
    { provide: ListAdminPlans, inject: [TENANT_TRANSACTION_RUNNER, PLAN_REPOSITORY], useFactory: (r: Runner, plans: PlanRepository) => new ListAdminPlans(r, plans) },
    { provide: GetAdminPlan, inject: [TENANT_TRANSACTION_RUNNER, PLAN_REPOSITORY], useFactory: (r: Runner, plans: PlanRepository) => new GetAdminPlan(r, plans) },
    {
      provide: CreateAdminPlan,
      inject: [TENANT_TRANSACTION_RUNNER, PLAN_REPOSITORY, PLAN_CATALOG, BILLING_GATEWAY, AUDIT_LOGGER],
      useFactory: (r: Runner, plans: PlanRepository, catalog: PlanCatalog, gateway: BillingGateway | null, audit: AuditLogger) => new CreateAdminPlan(r, plans, catalog, gateway, audit, log),
    },
    {
      provide: UpdateAdminPlan,
      inject: [TENANT_TRANSACTION_RUNNER, PLAN_REPOSITORY, PLAN_CATALOG, AUDIT_LOGGER],
      useFactory: (r: Runner, plans: PlanRepository, catalog: PlanCatalog, audit: AuditLogger) => new UpdateAdminPlan(r, plans, catalog, audit),
    },
    {
      provide: ChangeAdminPlanPrice,
      inject: [TENANT_TRANSACTION_RUNNER, PLAN_REPOSITORY, PLAN_CATALOG, BILLING_GATEWAY, AUDIT_LOGGER],
      useFactory: (r: Runner, plans: PlanRepository, catalog: PlanCatalog, gateway: BillingGateway | null, audit: AuditLogger) => new ChangeAdminPlanPrice(r, plans, catalog, gateway, audit, log),
    },
    {
      provide: ArchiveAdminPlan,
      inject: [TENANT_TRANSACTION_RUNNER, PLAN_REPOSITORY, PLAN_CATALOG, AUDIT_LOGGER],
      useFactory: (r: Runner, plans: PlanRepository, catalog: PlanCatalog, audit: AuditLogger) => new ArchiveAdminPlan(r, plans, catalog, audit),
    },
    {
      provide: UnarchiveAdminPlan,
      inject: [TENANT_TRANSACTION_RUNNER, PLAN_REPOSITORY, PLAN_CATALOG, AUDIT_LOGGER],
      useFactory: (r: Runner, plans: PlanRepository, catalog: PlanCatalog, audit: AuditLogger) => new UnarchiveAdminPlan(r, plans, catalog, audit),
    },
    { provide: SuspendTenant, inject: [TENANT_TRANSACTION_RUNNER, ADMIN_READER, AUDIT_LOGGER], useFactory: (r: Runner, reader: AdminReader, audit: AuditLogger) => new SuspendTenant(r, reader, audit) },
    { provide: UnsuspendTenant, inject: [TENANT_TRANSACTION_RUNNER, ADMIN_READER, AUDIT_LOGGER], useFactory: (r: Runner, reader: AdminReader, audit: AuditLogger) => new UnsuspendTenant(r, reader, audit) },
    { provide: ListAdminAuditLogs, inject: [TENANT_TRANSACTION_RUNNER, AUDIT_LOG_READER], useFactory: (r: Runner, logs: AuditLogReader) => new ListAdminAuditLogs(r, logs) },
    { provide: ListAdminAiJobs, inject: [TENANT_TRANSACTION_RUNNER, ADMIN_READER], useFactory: (r: Runner, reader: AdminReader) => new ListAdminAiJobs(r, reader) },
    { provide: RetryAdminAiJob, inject: [TENANT_TRANSACTION_RUNNER, ADMIN_READER, AUDIT_LOGGER], useFactory: (r: Runner, reader: AdminReader, audit: AuditLogger) => new RetryAdminAiJob(r, reader, audit) },
    { provide: ListAdminDomains, inject: [TENANT_TRANSACTION_RUNNER, ADMIN_READER], useFactory: (r: Runner, reader: AdminReader) => new ListAdminDomains(r, reader) },
    { provide: ListAdminFeePeriods, inject: [TENANT_TRANSACTION_RUNNER, ADMIN_READER], useFactory: (r: Runner, reader: AdminReader) => new ListAdminFeePeriods(r, reader) },
    { provide: ListAdminRefunds, inject: [TENANT_TRANSACTION_RUNNER, ADMIN_READER], useFactory: (r: Runner, reader: AdminReader) => new ListAdminRefunds(r, reader) },
  ],
})
export class AdminModule {}
