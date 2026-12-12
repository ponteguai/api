import { and, count, desc, eq, sql, type SQL } from 'drizzle-orm';
import * as schema from '../../../shared/infrastructure/persistence/schema';
import type { TenantDatabase } from '../../../shared/infrastructure/persistence/tenant-database';
import { ACTIVE_GRANT_JOIN, effectivePlanKey } from '../../admin/infrastructure/drizzle-admin.reader';
import type { Plan } from '../../billing/domain/plans';
import type { AnnouncementDraftFields, AnnouncementRepository, DeliveryOutcome } from '../application/ports';
import {
  pickRecipients,
  type Announcement,
  type AnnouncementAudience,
  type AudienceCandidate,
  type AnnouncementStatus,
  type ClaimedDelivery,
  type DeliveryFailure,
  type DeliveryStatus,
  type Recipient,
  type RecipientRoles,
  type ResolvedAudience,
} from '../domain/announcement';

const announcements = schema.announcements;
const deliveries = schema.announcementDeliveries;
const INSERT_CHUNK = 500;

type Row = typeof announcements.$inferSelect;

const toAnnouncement = (row: Row): Announcement => ({
  id: row.id,
  subject: row.subject,
  body: row.body,
  audience: row.audience as Announcement['audience'],
  planKeys: row.planKeys,
  tenantIds: row.tenantIds,
  recipientRoles: row.recipientRoles as RecipientRoles,
  includeSuspended: row.includeSuspended,
  status: row.status as AnnouncementStatus,
  createdBy: row.createdBy,
  sendRequestedBy: row.sendRequestedBy,
  sendRequestedAt: row.sendRequestedAt,
  sentAt: row.sentAt,
  recipients: row.recipientsCount,
  sent: row.sentCount,
  failed: row.failedCount,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
});

const uuidList = (values: readonly string[]): SQL => sql.join(values.map((value) => sql`${value}::uuid`), sql`, `);
const textList = (values: readonly string[]): SQL => sql.join(values.map((value) => sql`${value}`), sql`, `);

/** Platform-level tables: every query runs in the system scope set by the use case (RLS refuses anything else). */
export class DrizzleAnnouncementRepository implements AnnouncementRepository {
  constructor(private readonly db: TenantDatabase) {}

  async list(filter: { status?: AnnouncementStatus }, paging: { limit: number; offset: number }): Promise<{ items: Announcement[]; total: number }> {
    const where = filter.status ? eq(announcements.status, filter.status) : undefined;
    const rows = await this.db.tx.select().from(announcements).where(where).orderBy(desc(announcements.createdAt), desc(announcements.id)).limit(paging.limit).offset(paging.offset);
    const [total] = await this.db.tx.select({ n: count() }).from(announcements).where(where);
    return { items: rows.map(toAnnouncement), total: Number(total?.n ?? 0) };
  }

  async findById(id: string, options: { forUpdate?: boolean } = {}): Promise<Announcement | null> {
    const query = this.db.tx.select().from(announcements).where(eq(announcements.id, id));
    const [row] = options.forUpdate ? await query.for('update') : await query;
    return row ? toAnnouncement(row) : null;
  }

  async insert(announcement: Announcement): Promise<void> {
    await this.db.tx.insert(announcements).values({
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
      createdAt: announcement.createdAt,
      updatedAt: announcement.updatedAt,
    });
  }

  async updateDraft(id: string, fields: AnnouncementDraftFields, now: Date): Promise<void> {
    await this.db.tx
      .update(announcements)
      .set({
        subject: fields.subject,
        body: fields.body,
        audience: fields.audience,
        planKeys: fields.planKeys,
        tenantIds: fields.tenantIds,
        recipientRoles: fields.recipientRoles,
        includeSuspended: fields.includeSuspended,
        updatedAt: now,
      })
      .where(and(eq(announcements.id, id), eq(announcements.status, 'draft')));
  }

  async existingTenantIds(ids: readonly string[]): Promise<string[]> {
    if (ids.length === 0) return [];
    const result = await this.db.tx.execute(sql`select id from tenants where id in (${uuidList(ids)})`);
    return result.rows.map((row) => String(row.id));
  }

  async resolveAudience(audience: AnnouncementAudience, plans: readonly Plan[]): Promise<ResolvedAudience> {
    const roles = audience.recipientRoles === 'owners' ? ['owner'] : ['owner', 'admin'];
    const scope =
      audience.audience === 'plan'
        ? sql`${effectivePlanKey(plans)} in (${textList(audience.planKeys)})`
        : audience.audience === 'tenants'
          ? sql`tn.id in (${uuidList(audience.tenantIds)})`
          : sql`true`;
    const suspended = audience.includeSuspended && audience.audience !== 'all_active' ? sql`true` : sql`tn.status = 'active'`;
    // The query narrows the rows; pickRecipients applies the audience rules (and the one-e-mail-per-address rule)
    const result = await this.db.tx.execute(sql`
      select m.tenant_id, tn.status as tenant_status, ${effectivePlanKey(plans)} as plan_key, u.id as user_id, u.email, m.role, m.created_at
      from memberships m
      join users u on u.id = m.user_id
      join tenants tn on tn.id = m.tenant_id
      left join subscriptions s on s.tenant_id = tn.id
      ${ACTIVE_GRANT_JOIN}
      where m.role in (${textList(roles)})
        and u.email is not null and u.deleted_at is null
        and ${suspended}
        and ${scope}`);
    const candidates = result.rows.map(
      (row): AudienceCandidate => ({
        tenantId: String(row.tenant_id),
        tenantStatus: String(row.tenant_status),
        planKey: String(row.plan_key),
        userId: typeof row.user_id === 'string' ? row.user_id : null,
        email: typeof row.email === 'string' ? row.email : null,
        role: String(row.role),
        joinedAt: new Date(row.created_at as string | Date),
      }),
    );
    return pickRecipients(candidates, audience);
  }

  async startSending(id: string, recipients: readonly Recipient[], by: string, now: Date): Promise<void> {
    for (let start = 0; start < recipients.length; start += INSERT_CHUNK) {
      const chunk = recipients.slice(start, start + INSERT_CHUNK);
      await this.db.tx
        .insert(deliveries)
        .values(chunk.map((recipient) => ({ announcementId: id, tenantId: recipient.tenantId, userId: recipient.userId, email: recipient.email, createdAt: now, updatedAt: now })))
        .onConflictDoNothing({ target: [deliveries.announcementId, deliveries.email] });
    }
    await this.db.tx.execute(sql`
      update announcements set status = 'sending', send_requested_by = ${by}, send_requested_at = ${now}::timestamptz, updated_at = ${now}::timestamptz,
        recipients_count = (select count(*) from announcement_deliveries d where d.announcement_id = ${id}::uuid)::int
      where id = ${id}::uuid and status = 'draft'`);
  }

  async failures(id: string, limit: number): Promise<DeliveryFailure[]> {
    const result = await this.db.tx.execute(sql`
      select d.tenant_id, tn.name as tenant_name, d.email, d.status, d.attempts, d.error, d.updated_at
      from announcement_deliveries d left join tenants tn on tn.id = d.tenant_id
      where d.announcement_id = ${id}::uuid and (d.status = 'failed' or (d.status = 'pending' and d.error is not null))
      order by d.updated_at desc, d.id
      limit ${limit}`);
    return result.rows.map((row) => ({
      tenantId: String(row.tenant_id),
      tenantName: typeof row.tenant_name === 'string' ? row.tenant_name : null,
      email: String(row.email),
      status: String(row.status) as DeliveryStatus,
      attempts: Number(row.attempts),
      error: typeof row.error === 'string' ? row.error : null,
      updatedAt: new Date(row.updated_at as string | Date),
    }));
  }

  async claimDeliveries(limit: number, now: Date, lockedUntil: Date): Promise<ClaimedDelivery[]> {
    const result = await this.db.tx.execute(sql`
      with due as (
        select d.id from announcement_deliveries d
        join announcements a on a.id = d.announcement_id
        where d.status = 'pending' and a.status = 'sending'
          and (d.locked_until is null or d.locked_until <= ${now}::timestamptz)
        order by d.created_at, d.id
        limit ${limit}
        for update of d skip locked
      )
      update announcement_deliveries d
      set locked_until = ${lockedUntil}::timestamptz, updated_at = ${now}::timestamptz
      from due, announcements a
      where d.id = due.id and a.id = d.announcement_id
      returning d.id, d.announcement_id, d.email, d.attempts, a.subject, a.body`);
    return result.rows.map((row) => ({
      id: String(row.id),
      announcementId: String(row.announcement_id),
      email: String(row.email),
      attempts: Number(row.attempts),
      subject: String(row.subject),
      body: String(row.body),
    }));
  }

  async recordDelivery(id: string, outcome: DeliveryOutcome, now: Date): Promise<void> {
    const set =
      outcome.status === 'sent'
        ? { status: 'sent', sentAt: now, error: null, lockedUntil: null }
        : outcome.status === 'failed'
          ? { status: 'failed', error: outcome.error, lockedUntil: null }
          : { status: 'pending', error: outcome.error, lockedUntil: outcome.retryAt };
    await this.db.tx
      .update(deliveries)
      .set({ ...set, attempts: sql`${deliveries.attempts} + 1`, updatedAt: now })
      .where(and(eq(deliveries.id, id), eq(deliveries.status, 'pending')));
  }

  async refreshProgress(now: Date, ids?: readonly string[]): Promise<void> {
    const only = ids ? (ids.length === 0 ? sql`false` : sql`a.id in (${uuidList(ids)})`) : sql`true`;
    await this.db.tx.execute(sql`
      with counts as (
        select a.id,
          count(*) filter (where d.status = 'sent')::int as sent,
          count(*) filter (where d.status = 'failed')::int as failed,
          count(*) filter (where d.status = 'pending')::int as pending
        from announcements a left join announcement_deliveries d on d.announcement_id = a.id
        where a.status = 'sending' and ${only}
        group by a.id
      )
      update announcements a
      set sent_count = c.sent, failed_count = c.failed, updated_at = ${now}::timestamptz,
        status = case when c.pending > 0 then 'sending' when c.sent = 0 and c.failed > 0 then 'failed' else 'sent' end,
        sent_at = case when c.pending > 0 then null else ${now}::timestamptz end
      from counts c
      where a.id = c.id`);
  }
}
