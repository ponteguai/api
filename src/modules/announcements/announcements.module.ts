import { type BeforeApplicationShutdown, Inject, Logger, Module, type OnApplicationBootstrap } from '@nestjs/common';
import { EMAIL_SENDER, type EmailSender } from '../../shared/application/email-sender.port';
import { TENANT_TRANSACTION_RUNNER, type TenantTransactionRunner } from '../../shared/application/tenant-transaction-runner.port';
import { TenantDatabase } from '../../shared/infrastructure/persistence/tenant-database';
import { AUDIT_LOGGER, type AuditLogger } from '../audit/application/audit';
import { EntitlementsModule } from '../billing/billing.module';
import { PLAN_CATALOG, type PlanCatalog } from '../billing/application/ports';
import { AnnouncementDispatcher } from './application/announcement-dispatcher';
import { CreateAnnouncement, GetAnnouncement, ListAnnouncements, PreviewAnnouncement, SendAnnouncement, SendTestAnnouncement, UpdateAnnouncement } from './application/announcement-use-cases';
import { ANNOUNCEMENT_REPOSITORY, type AnnouncementRepository } from './application/ports';
import { DrizzleAnnouncementRepository } from './infrastructure/drizzle-announcement.repository';

type Runner = TenantTransactionRunner;

const logger = new Logger('Announcements');
const log = (message: string, error?: unknown) => (error ? logger.error(`${message}: ${error instanceof Error ? error.message : 'unknown error'}`) : logger.log(message));

/** 10 e-mails, then 2 s of pause: about 5 per second at most, well under the providers' limits. */
const DISPATCH = { batchSize: 10, batchPauseMs: 2_000, claimMs: 5 * 60_000, pollMs: 60_000, retryDelayMs: 10 * 60_000 };

@Module({
  imports: [EntitlementsModule],
  providers: [
    { provide: ANNOUNCEMENT_REPOSITORY, inject: [TenantDatabase], useFactory: (db: TenantDatabase) => new DrizzleAnnouncementRepository(db) },
    {
      provide: AnnouncementDispatcher,
      inject: [TENANT_TRANSACTION_RUNNER, ANNOUNCEMENT_REPOSITORY, EMAIL_SENDER],
      useFactory: (runner: Runner, repository: AnnouncementRepository, sender: EmailSender) => new AnnouncementDispatcher({ runner, repository, sender, log, ...DISPATCH }),
    },
    { provide: ListAnnouncements, inject: [TENANT_TRANSACTION_RUNNER, ANNOUNCEMENT_REPOSITORY], useFactory: (r: Runner, repo: AnnouncementRepository) => new ListAnnouncements(r, repo) },
    {
      provide: GetAnnouncement,
      inject: [TENANT_TRANSACTION_RUNNER, ANNOUNCEMENT_REPOSITORY, PLAN_CATALOG],
      useFactory: (r: Runner, repo: AnnouncementRepository, catalog: PlanCatalog) => new GetAnnouncement(r, repo, catalog),
    },
    {
      provide: CreateAnnouncement,
      inject: [TENANT_TRANSACTION_RUNNER, ANNOUNCEMENT_REPOSITORY, PLAN_CATALOG, AUDIT_LOGGER],
      useFactory: (r: Runner, repo: AnnouncementRepository, catalog: PlanCatalog, audit: AuditLogger) => new CreateAnnouncement(r, repo, catalog, audit),
    },
    {
      provide: UpdateAnnouncement,
      inject: [TENANT_TRANSACTION_RUNNER, ANNOUNCEMENT_REPOSITORY, PLAN_CATALOG, AUDIT_LOGGER],
      useFactory: (r: Runner, repo: AnnouncementRepository, catalog: PlanCatalog, audit: AuditLogger) => new UpdateAnnouncement(r, repo, catalog, audit),
    },
    { provide: PreviewAnnouncement, inject: [TENANT_TRANSACTION_RUNNER, ANNOUNCEMENT_REPOSITORY], useFactory: (r: Runner, repo: AnnouncementRepository) => new PreviewAnnouncement(r, repo) },
    {
      provide: SendTestAnnouncement,
      inject: [TENANT_TRANSACTION_RUNNER, ANNOUNCEMENT_REPOSITORY, EMAIL_SENDER, AUDIT_LOGGER],
      useFactory: (r: Runner, repo: AnnouncementRepository, sender: EmailSender, audit: AuditLogger) => new SendTestAnnouncement(r, repo, sender, audit),
    },
    {
      provide: SendAnnouncement,
      inject: [TENANT_TRANSACTION_RUNNER, ANNOUNCEMENT_REPOSITORY, PLAN_CATALOG, AUDIT_LOGGER, AnnouncementDispatcher],
      useFactory: (r: Runner, repo: AnnouncementRepository, catalog: PlanCatalog, audit: AuditLogger, dispatcher: AnnouncementDispatcher) =>
        new SendAnnouncement(r, repo, catalog, audit, () => dispatcher.wake()),
    },
  ],
  exports: [ListAnnouncements, GetAnnouncement, CreateAnnouncement, UpdateAnnouncement, PreviewAnnouncement, SendTestAnnouncement, SendAnnouncement],
})
export class AnnouncementsModule implements OnApplicationBootstrap, BeforeApplicationShutdown {
  constructor(@Inject(AnnouncementDispatcher) private readonly dispatcher: AnnouncementDispatcher) {}

  // Resumes a send interrupted by a restart, then polls as a safety net
  onApplicationBootstrap(): void {
    this.dispatcher.start();
  }

  // Runs before the database pool is closed (onApplicationShutdown)
  async beforeApplicationShutdown(): Promise<void> {
    await this.dispatcher.stop();
  }
}
