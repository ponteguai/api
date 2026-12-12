import { createHash, randomUUID } from 'node:crypto';
import type { EmailSender } from '../../../shared/application/email-sender.port';
import type { TenantTransactionRunner } from '../../../shared/application/tenant-transaction-runner.port';
import { BusinessRuleError, ConflictError, NotFoundError, ValidationError } from '../../../shared/domain/errors';
import { renderAnnouncement, type RenderedEmail } from '../../../shared/domain/email-templates';
import { assertUuid } from '../../../shared/domain/validation';
import { NO_AUDIT, parsePaging, type AuditLogger } from '../../audit/application/audit';
import { AUDIT_ACTIONS, createdFields, fieldChanges } from '../../audit/domain/audit';
import type { PlanCatalog } from '../../billing/application/ports';
import {
  ANNOUNCEMENT_STATUSES,
  normalizeAudience,
  type Announcement,
  type AnnouncementAudience,
  type AnnouncementStatus,
  type CreateAnnouncementInput,
  type DeliveryFailure,
  type SendAnnouncementInput,
  type UpdateAnnouncementInput,
} from '../domain/announcement';
import type { AnnouncementDraftFields, AnnouncementRepository } from './ports';

interface Clock {
  newId: () => string;
  now: () => Date;
}

const defaultClock: Clock = { newId: randomUUID, now: () => new Date() };

const FAILURES_SHOWN = 100;

export interface AnnouncementView {
  id: string;
  subject: string;
  body: string;
  audience: Announcement['audience'];
  planKeys: string[];
  tenantIds: string[];
  recipientRoles: Announcement['recipientRoles'];
  includeSuspended: boolean;
  status: AnnouncementStatus;
  createdBy: string;
  sendRequestedAt: Date | null;
  sentAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  counts: { recipients: number; sent: number; failed: number; pending: number };
}

export interface AnnouncementDetail extends AnnouncementView {
  /** Who would receive the draft right now (null once it was sent: then `counts.recipients` is what counts). */
  audienceSize: { companies: number; emails: number } | null;
  /** Up to 100 failed deliveries (and pending ones that already failed an attempt), most recent first. */
  failures: DeliveryFailure[];
}

export function toAnnouncementView(announcement: Announcement): AnnouncementView {
  return {
    id: announcement.id,
    subject: announcement.subject,
    body: announcement.body,
    audience: announcement.audience,
    planKeys: announcement.planKeys,
    tenantIds: announcement.tenantIds,
    recipientRoles: announcement.recipientRoles,
    includeSuspended: announcement.includeSuspended,
    status: announcement.status,
    createdBy: announcement.createdBy,
    sendRequestedAt: announcement.sendRequestedAt,
    sentAt: announcement.sentAt,
    createdAt: announcement.createdAt,
    updatedAt: announcement.updatedAt,
    counts: {
      recipients: announcement.recipients,
      sent: announcement.sent,
      failed: announcement.failed,
      pending: Math.max(0, announcement.recipients - announcement.sent - announcement.failed),
    },
  };
}

/** The flat, scalar shape that goes through the audit allowlist (the body is free text: never audited). */
const auditShape = (fields: AnnouncementDraftFields): Record<string, unknown> => ({
  subject: fields.subject,
  audience: fields.audience,
  planKeys: fields.planKeys,
  tenantCount: fields.tenantIds.length,
  recipientRoles: fields.recipientRoles,
  includeSuspended: fields.includeSuspended,
});
const AUDITED_DRAFT_FIELDS = ['subject', 'audience', 'planKeys', 'tenantCount', 'recipientRoles', 'includeSuspended'] as const;

/** A stable uuid from the caller's Idempotency-Key, so a retried create finds the draft it already made. */
const idFromKey = (by: string, idempotencyKey: string): string => {
  const hex = createHash('sha256').update(`announcement:${by}:${idempotencyKey}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

function draftOf(announcement: Announcement): Announcement {
  if (announcement.status !== 'draft') throw new ConflictError(`the announcement is ${announcement.status}: only a draft can be changed or sent`);
  return announcement;
}

/** Normalizes the audience and checks it against the plans and tenants that exist. Runs in the system scope. */
async function validatedAudience(input: AnnouncementAudience, catalog: PlanCatalog, repository: AnnouncementRepository): Promise<AnnouncementAudience> {
  const { audience, problem } = normalizeAudience(input);
  if (problem) throw new ValidationError(problem);
  if (audience.audience === 'plan') {
    const known = new Set((await catalog.list()).map((plan) => plan.key));
    const unknown = audience.planKeys.filter((key) => !known.has(key));
    if (unknown.length > 0) throw new ValidationError(`planKeys: unknown plan ${unknown.join(', ')}`);
  }
  if (audience.audience === 'tenants') {
    const found = new Set(await repository.existingTenantIds(audience.tenantIds));
    const missing = audience.tenantIds.filter((id) => !found.has(id));
    if (missing.length > 0) throw new ValidationError(`tenantIds: unknown company ${missing.slice(0, 5).join(', ')}`);
  }
  return audience;
}

export class ListAnnouncements {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly repository: AnnouncementRepository,
  ) {}

  async execute(input: Record<string, unknown>): Promise<{ items: AnnouncementView[]; total: number }> {
    const status = input.status === undefined || input.status === '' ? undefined : input.status;
    if (status !== undefined && !(ANNOUNCEMENT_STATUSES as readonly unknown[]).includes(status)) throw new ValidationError(`status must be one of: ${ANNOUNCEMENT_STATUSES.join(', ')}`);
    const paging = parsePaging(input);
    const page = await this.runner.runAsSystem(() => this.repository.list({ status: status as AnnouncementStatus | undefined }, paging));
    return { items: page.items.map(toAnnouncementView), total: page.total };
  }
}

export class GetAnnouncement {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly repository: AnnouncementRepository,
    private readonly catalog: PlanCatalog,
  ) {}

  execute(id: string): Promise<AnnouncementDetail> {
    assertUuid(id, 'announcementId');
    return this.runner.runAsSystem(async () => {
      const announcement = await this.repository.findById(id);
      if (!announcement) throw new NotFoundError('Announcement', id);
      let audienceSize: AnnouncementDetail['audienceSize'] = null;
      if (announcement.status === 'draft') {
        const resolved = await this.repository.resolveAudience(announcement, await this.catalog.list());
        audienceSize = { companies: resolved.companies, emails: resolved.recipients.length };
      }
      const failures = announcement.status === 'draft' ? [] : await this.repository.failures(id, FAILURES_SHOWN);
      return { ...toAnnouncementView(announcement), audienceSize, failures };
    });
  }
}

export class CreateAnnouncement {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly repository: AnnouncementRepository,
    private readonly catalog: PlanCatalog,
    private readonly audit: AuditLogger = NO_AUDIT,
    private readonly clock: Clock = defaultClock,
  ) {}

  /** `by` is the admin's Clerk user id. `replayed` is true when the same Idempotency-Key had already created this draft. */
  async execute(input: CreateAnnouncementInput, by: string, idempotencyKey: string | null = null): Promise<{ announcement: AnnouncementView; replayed: boolean }> {
    const id = idempotencyKey ? idFromKey(by, idempotencyKey) : this.clock.newId();
    return this.runner.runAsSystem(async () => {
      const existing = idempotencyKey ? await this.repository.findById(id) : null;
      if (existing) return { announcement: toAnnouncementView(existing), replayed: true };

      const audience = await validatedAudience(
        { audience: input.audience, planKeys: input.planKeys ?? [], tenantIds: input.tenantIds ?? [], recipientRoles: input.recipientRoles ?? 'owners', includeSuspended: input.includeSuspended ?? false },
        this.catalog,
        this.repository,
      );
      const now = this.clock.now();
      const announcement: Announcement = {
        id,
        subject: input.subject,
        body: input.body,
        ...audience,
        status: 'draft',
        createdBy: by,
        sendRequestedBy: null,
        sendRequestedAt: null,
        sentAt: null,
        recipients: 0,
        sent: 0,
        failed: 0,
        createdAt: now,
        updatedAt: now,
      };
      await this.repository.insert(announcement);
      await this.audit.record({
        tenantId: null,
        action: AUDIT_ACTIONS.adminAnnouncementCreated,
        entityType: 'announcement',
        entityId: id,
        summary: 'Announcement draft created',
        changes: createdFields(auditShape(announcement), AUDITED_DRAFT_FIELDS),
      });
      return { announcement: toAnnouncementView(announcement), replayed: false };
    });
  }
}

export class UpdateAnnouncement {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly repository: AnnouncementRepository,
    private readonly catalog: PlanCatalog,
    private readonly audit: AuditLogger = NO_AUDIT,
    private readonly now: () => Date = () => new Date(),
  ) {}

  execute(id: string, input: UpdateAnnouncementInput): Promise<AnnouncementView> {
    assertUuid(id, 'announcementId');
    return this.runner.runAsSystem(async () => {
      const found = await this.repository.findById(id, { forUpdate: true });
      if (!found) throw new NotFoundError('Announcement', id);
      const before = draftOf(found);
      const audience = await validatedAudience(
        {
          audience: input.audience ?? before.audience,
          planKeys: input.planKeys ?? before.planKeys,
          tenantIds: input.tenantIds ?? before.tenantIds,
          recipientRoles: input.recipientRoles ?? before.recipientRoles,
          includeSuspended: input.includeSuspended ?? before.includeSuspended,
        },
        this.catalog,
        this.repository,
      );
      const fields: AnnouncementDraftFields = { subject: input.subject ?? before.subject, body: input.body ?? before.body, ...audience };
      const changes = fieldChanges(auditShape(before), auditShape(fields), AUDITED_DRAFT_FIELDS);
      if (Object.keys(changes).length === 0 && fields.body === before.body) return toAnnouncementView(before);
      await this.repository.updateDraft(id, fields, this.now());
      await this.audit.record({
        tenantId: null,
        action: AUDIT_ACTIONS.adminAnnouncementUpdated,
        entityType: 'announcement',
        entityId: id,
        summary: fields.body === before.body ? 'Announcement draft updated' : 'Announcement draft updated (body changed)',
        changes,
      });
      return toAnnouncementView((await this.repository.findById(id))!);
    });
  }
}

/** The e-mail exactly as recipients will get it. Sends and saves nothing. */
export class PreviewAnnouncement {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly repository: AnnouncementRepository,
  ) {}

  async execute(id: string): Promise<RenderedEmail> {
    assertUuid(id, 'announcementId');
    const announcement = await this.runner.runAsSystem(() => this.repository.findById(id));
    if (!announcement) throw new NotFoundError('Announcement', id);
    return renderAnnouncement({ subject: announcement.subject, body: announcement.body });
  }
}

/** Sends the announcement (subject prefixed `[TESTE] `) only to the calling admin's own e-mail. Creates no delivery. */
export class SendTestAnnouncement {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly repository: AnnouncementRepository,
    private readonly sender: EmailSender,
    private readonly audit: AuditLogger = NO_AUDIT,
  ) {}

  async execute(id: string, admin: { email: string | null }): Promise<{ sentTo: string }> {
    assertUuid(id, 'announcementId');
    if (!admin.email) throw new BusinessRuleError('your account has no e-mail address to send the test to');
    const announcement = await this.runner.runAsSystem(() => this.repository.findById(id));
    if (!announcement) throw new NotFoundError('Announcement', id);
    const result = await this.sender.send({ to: admin.email, ...renderAnnouncement({ subject: announcement.subject, body: announcement.body, test: true }) });
    if (!result.success) throw new BusinessRuleError('the test e-mail could not be sent: no e-mail provider accepted it (check the e-mail configuration)');
    await this.runner.runAsSystem(() =>
      this.audit.record({
        tenantId: null,
        action: AUDIT_ACTIONS.adminAnnouncementTestSent,
        entityType: 'announcement',
        entityId: id,
        summary: 'Announcement test e-mail sent to the admin',
      }),
    );
    return { sentTo: admin.email };
  }
}

/**
 * Starts sending a draft: resolves the audience once (the confirmed `expectedRecipients` must still match), writes one
 * pending delivery per address and moves the announcement to `sending`; the dispatcher does the actual sending in the
 * background. Calling it again once started changes nothing (`replayed`): nobody is e-mailed twice.
 */
export class SendAnnouncement {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly repository: AnnouncementRepository,
    private readonly catalog: PlanCatalog,
    private readonly audit: AuditLogger = NO_AUDIT,
    /** Called after the send committed, to wake the dispatcher up. */
    private readonly onStarted: () => void = () => undefined,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async execute(id: string, by: string, input: SendAnnouncementInput): Promise<{ announcement: AnnouncementView; replayed: boolean }> {
    assertUuid(id, 'announcementId');
    const result = await this.runner.runAsSystem(async () => {
      const announcement = await this.repository.findById(id, { forUpdate: true });
      if (!announcement) throw new NotFoundError('Announcement', id);
      if (announcement.status !== 'draft') return { announcement: toAnnouncementView(announcement), replayed: true };

      const { recipients, companies } = await this.repository.resolveAudience(announcement, await this.catalog.list());
      if (recipients.length === 0) throw new BusinessRuleError('nobody would receive this announcement: the audience has no owner with an e-mail');
      if (recipients.length !== input.expectedRecipients) {
        throw new ConflictError(`the audience changed: it now has ${recipients.length} e-mail(s) in ${companies} company(ies), not ${input.expectedRecipients}; review and confirm again`);
      }
      await this.repository.startSending(id, recipients, by, this.now());
      await this.audit.record({
        tenantId: null,
        action: AUDIT_ACTIONS.adminAnnouncementSendStarted,
        entityType: 'announcement',
        entityId: id,
        summary: `Announcement sending started to ${recipients.length} e-mail(s) in ${companies} company(ies)`,
        changes: { status: { before: 'draft', after: 'sending' }, recipients: { after: recipients.length }, companies: { after: companies } },
      });
      return { announcement: toAnnouncementView((await this.repository.findById(id))!), replayed: false };
    });
    if (!result.replayed) this.onStarted();
    return result;
  }
}
