import { Inject, Logger, Module, type BeforeApplicationShutdown, type OnApplicationBootstrap } from '@nestjs/common';
import { EMAIL_SENDER, type EmailSender } from '../../shared/application/email-sender.port';
import { renderStaffAlert } from '../../shared/domain/email-templates';
import { INTEGRATION_STATUS, type IntegrationStatusRecorder } from '../../shared/application/integration-status.port';
import { TENANT_TRANSACTION_RUNNER, type TenantTransactionRunner } from '../../shared/application/tenant-transaction-runner.port';
import { ENV, type Env } from '../../shared/infrastructure/config/env';
import { APP_VERSION } from '../../shared/infrastructure/config/version';
import { ReadinessService } from '../../shared/infrastructure/observability/health';
import { AUDIT_LOGGER, AUDIT_LOG_READER, type AuditLogReader, type AuditLogger } from '../audit/application/audit';
import { EntitlementsModule } from '../billing/billing.module';
import { BILLING_GATEWAY, PLAN_CATALOG, PLAN_GRANT_REPOSITORY, PLAN_REPOSITORY, type BillingGateway, type PlanCatalog, type PlanGrantRepository, type PlanRepository } from '../billing/application/ports';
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
import { AnnouncementsModule } from '../announcements/announcements.module';
import { PaymentsModule } from '../payments/payments.module';
import { AssistantModule } from '../assistant/assistant.module';
import { MESSAGING_GATEWAY, type MessagingGateway } from '../assistant/application/ports';
import type { HandleStripeWebhook } from '../billing/application/billing-use-cases';
import { BillingModule } from '../billing/billing.module';
import { STRIPE_WEBHOOK_HANDLER } from '../billing/infrastructure/billing.controllers';
import { DOMAIN_PROVISIONER, type DomainProvisioner } from '../domains/application/ports';
import { DomainsModule } from '../domains/domains.module';
import { TENANT_STORAGE_ERASER, type TenantStorageEraser } from '../storage/application/ports';
import { GetTenantDeletion, RequestTenantDeletion, RunTenantDeletion } from './application/tenant-deletion';
import { DrizzleTenantDeletionRepository } from './infrastructure/drizzle-tenant-deletion.repository';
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
import { GetTenantPlanGrants, GrantPlan, RevokePlanGrant } from './application/plan-grants';
import { AdminController } from './infrastructure/admin.controller';
import { AdminPlanGrantsController } from './infrastructure/admin-plan-grants.controller';
import { AdminAnnouncementsController } from './infrastructure/admin-announcements.controller';
import {
  CheckIntegration,
  GetPlatformHealth,
  HEALTH_SIGNALS_READER,
  INTEGRATION_PROBES,
  PLATFORM_HEALTH_SOURCES,
  type HealthSignalsReader,
  type IntegrationProbes,
  type PlatformHealthSources,
} from './application/admin-health';
import { AdminHealthController } from './infrastructure/admin-health.controller';
import { HealthMonitor } from './application/health-monitor';
import { ADMIN_INSIGHTS_READER, GetAdminAiUsage, ListAdminChannels, type AdminInsightsReader } from './application/admin-insights';
import { AdminInsightsController } from './infrastructure/admin-insights.controller';
import { AdminPlansController } from './infrastructure/admin-plans.controller';
import { DrizzleAdminInsightsReader } from './infrastructure/drizzle-admin-insights.reader';
import { DrizzleAdminReader } from './infrastructure/drizzle-admin.reader';
import { DrizzleHealthSignalsReader } from './infrastructure/drizzle-admin-health.reader';
import { createIntegrationProbes, createPlatformHealthSources } from './infrastructure/health-sources';
import { AdminSearchController } from './infrastructure/admin-search.controller';
import { DrizzleAdminSearchReader } from './infrastructure/drizzle-admin-search.reader';
import { ADMIN_SEARCH_READER, SearchAdmin, type AdminSearchReader } from './application/admin-search';
import { PlatformAdminGuard } from './infrastructure/platform-admin.guard';

type Runner = TenantTransactionRunner;

const logger = new Logger('AdminBilling');
const log = (message: string) => logger.error(message);
const deletionLogger = new Logger('TenantDeletion');
const monitorLogger = new Logger('HealthMonitor');

const HEALTH_MONITOR = Symbol('HealthMonitor');

@Module({
  imports: [IdentityModule, EntitlementsModule, PaymentsModule, AnnouncementsModule, BillingModule, AssistantModule, DomainsModule],
  controllers: [AdminController, AdminPlansController, AdminPlanGrantsController, AdminAnnouncementsController, AdminHealthController, AdminInsightsController, AdminSearchController],
  providers: [
    PlatformAdminGuard,
    { provide: ADMIN_READER, useClass: DrizzleAdminReader },
    DrizzleTenantDeletionRepository,
    {
      provide: RunTenantDeletion,
      inject: [TENANT_TRANSACTION_RUNNER, DrizzleTenantDeletionRepository, STRIPE_WEBHOOK_HANDLER, MESSAGING_GATEWAY, DOMAIN_PROVISIONER, TENANT_STORAGE_ERASER, AUDIT_LOGGER],
      useFactory: (
        r: Runner,
        deletions: DrizzleTenantDeletionRepository,
        billing: HandleStripeWebhook | null,
        whatsapp: MessagingGateway,
        domains: DomainProvisioner,
        storage: TenantStorageEraser | null,
        audit: AuditLogger,
      ) => new RunTenantDeletion({ runner: r, deletions, billing, whatsapp, domains, storage, audit, log: (message) => deletionLogger.error(message) }),
    },
    {
      provide: RequestTenantDeletion,
      inject: [TENANT_TRANSACTION_RUNNER, DrizzleTenantDeletionRepository, RunTenantDeletion, AUDIT_LOGGER],
      useFactory: (r: Runner, deletions: DrizzleTenantDeletionRepository, run: RunTenantDeletion, audit: AuditLogger) => new RequestTenantDeletion(r, deletions, run, { audit }),
    },
    { provide: GetTenantDeletion, inject: [TENANT_TRANSACTION_RUNNER, DrizzleTenantDeletionRepository], useFactory: (r: Runner, deletions: DrizzleTenantDeletionRepository) => new GetTenantDeletion(r, deletions) },
    { provide: ADMIN_INSIGHTS_READER, useClass: DrizzleAdminInsightsReader },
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
    {
      provide: GetTenantPlanGrants,
      inject: [TENANT_TRANSACTION_RUNNER, ADMIN_READER, PLAN_GRANT_REPOSITORY, PLAN_CATALOG],
      useFactory: (r: Runner, reader: AdminReader, grants: PlanGrantRepository, catalog: PlanCatalog) => new GetTenantPlanGrants(r, reader, grants, catalog),
    },
    {
      provide: GrantPlan,
      inject: [TENANT_TRANSACTION_RUNNER, ADMIN_READER, PLAN_GRANT_REPOSITORY, PLAN_CATALOG, AUDIT_LOGGER],
      useFactory: (r: Runner, reader: AdminReader, grants: PlanGrantRepository, catalog: PlanCatalog, audit: AuditLogger) => new GrantPlan(r, reader, grants, catalog, audit),
    },
    {
      provide: RevokePlanGrant,
      inject: [TENANT_TRANSACTION_RUNNER, ADMIN_READER, PLAN_GRANT_REPOSITORY, PLAN_CATALOG, AUDIT_LOGGER],
      useFactory: (r: Runner, reader: AdminReader, grants: PlanGrantRepository, catalog: PlanCatalog, audit: AuditLogger) => new RevokePlanGrant(r, reader, grants, catalog, audit),
    },
    { provide: SuspendTenant, inject: [TENANT_TRANSACTION_RUNNER, ADMIN_READER, AUDIT_LOGGER], useFactory: (r: Runner, reader: AdminReader, audit: AuditLogger) => new SuspendTenant(r, reader, audit) },
    {
      provide: UnsuspendTenant,
      inject: [TENANT_TRANSACTION_RUNNER, ADMIN_READER, AUDIT_LOGGER, DrizzleTenantDeletionRepository],
      useFactory: (r: Runner, reader: AdminReader, audit: AuditLogger, deletions: DrizzleTenantDeletionRepository) => new UnsuspendTenant(r, reader, audit, deletions),
    },
    { provide: ListAdminAuditLogs, inject: [TENANT_TRANSACTION_RUNNER, AUDIT_LOG_READER], useFactory: (r: Runner, logs: AuditLogReader) => new ListAdminAuditLogs(r, logs) },
    { provide: ListAdminAiJobs, inject: [TENANT_TRANSACTION_RUNNER, ADMIN_READER], useFactory: (r: Runner, reader: AdminReader) => new ListAdminAiJobs(r, reader) },
    { provide: RetryAdminAiJob, inject: [TENANT_TRANSACTION_RUNNER, ADMIN_READER, AUDIT_LOGGER], useFactory: (r: Runner, reader: AdminReader, audit: AuditLogger) => new RetryAdminAiJob(r, reader, audit) },
    { provide: ListAdminDomains, inject: [TENANT_TRANSACTION_RUNNER, ADMIN_READER], useFactory: (r: Runner, reader: AdminReader) => new ListAdminDomains(r, reader) },
    { provide: ListAdminFeePeriods, inject: [TENANT_TRANSACTION_RUNNER, ADMIN_READER], useFactory: (r: Runner, reader: AdminReader) => new ListAdminFeePeriods(r, reader) },
    { provide: ListAdminChannels, inject: [TENANT_TRANSACTION_RUNNER, ADMIN_INSIGHTS_READER], useFactory: (r: Runner, reader: AdminInsightsReader) => new ListAdminChannels(r, reader) },
    {
      provide: GetAdminAiUsage,
      inject: [TENANT_TRANSACTION_RUNNER, ADMIN_INSIGHTS_READER, PLAN_CATALOG],
      useFactory: (r: Runner, reader: AdminInsightsReader, catalog: PlanCatalog) => new GetAdminAiUsage(r, reader, catalog),
    },
    { provide: ListAdminRefunds, inject: [TENANT_TRANSACTION_RUNNER, ADMIN_READER], useFactory: (r: Runner, reader: AdminReader) => new ListAdminRefunds(r, reader) },
    { provide: HEALTH_SIGNALS_READER, useClass: DrizzleHealthSignalsReader },
    {
      provide: PLATFORM_HEALTH_SOURCES,
      inject: [ENV, ReadinessService],
      useFactory: (env: Env, readiness: ReadinessService): PlatformHealthSources => createPlatformHealthSources({ env, readiness, version: APP_VERSION, fetch }),
    },
    { provide: INTEGRATION_PROBES, inject: [ENV], useFactory: (env: Env): IntegrationProbes => createIntegrationProbes(env, fetch) },
    {
      provide: GetPlatformHealth,
      inject: [TENANT_TRANSACTION_RUNNER, HEALTH_SIGNALS_READER, PLATFORM_HEALTH_SOURCES, INTEGRATION_STATUS, ENV],
      useFactory: (r: Runner, reader: HealthSignalsReader, sources: PlatformHealthSources, status: IntegrationStatusRecorder, env: Env) =>
        new GetPlatformHealth(r, reader, sources, status, undefined, env.ALERT_QUEUE_BACKLOG_SECONDS),
    },
    // Only runs when someone is listed to receive the alerts
    {
      provide: HEALTH_MONITOR,
      inject: [GetPlatformHealth, EMAIL_SENDER, ENV],
      useFactory: (health: GetPlatformHealth, sender: EmailSender, env: Env): HealthMonitor | null => {
        const recipients = env.PLATFORM_ALERT_EMAILS;
        if (recipients.length === 0) return null;
        const actionUrl = env.APP_URL ? `${env.APP_URL}/admin/health` : null;
        return new HealthMonitor({
          health,
          reminderMs: env.ALERT_REMINDER_HOURS * 60 * 60_000,
          log: (message, error) => monitorLogger.error(error instanceof Error ? `${message}: ${error.message}` : message),
          send: async (alert) => {
            const email = renderStaffAlert({ title: alert.title, lines: alert.lines, actionUrl, actionLabel: 'Abrir a saúde da plataforma' });
            const result = await sender.send({ to: recipients, ...email });
            if (!result.success) monitorLogger.error(`platform alert not delivered: ${result.error ?? 'unknown error'}`);
          },
        });
      },
    },
    { provide: CheckIntegration, inject: [INTEGRATION_PROBES, INTEGRATION_STATUS], useFactory: (probes: IntegrationProbes, status: IntegrationStatusRecorder) => new CheckIntegration(probes, status) },
  ],
})
export class AdminModule implements OnApplicationBootstrap, BeforeApplicationShutdown {
  constructor(
    @Inject(HEALTH_MONITOR) private readonly monitor: HealthMonitor | null,
    @Inject(ENV) private readonly env: Env,
  ) {}

  onApplicationBootstrap(): void {
    this.monitor?.start(this.env.HEALTH_MONITOR_INTERVAL_SECONDS * 1000);
  }

  beforeApplicationShutdown(): void {
    this.monitor?.stop();
  }
}
