import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { EmailMessage, EmailSendResult } from '../../../shared/application/email-sender.port';
import { BusinessRuleError, ConflictError, NotFoundError, ValidationError } from '../../../shared/domain/errors';
import type { AuditEntry } from '../../audit/domain/audit';
import { planFixture, testCatalog } from '../../billing/infrastructure/testing/in-memory-plans';
import type { Plan } from '../../billing/domain/plans';
import {
  pickRecipients,
  type Announcement,
  type AnnouncementAudience,
  type AnnouncementStatus,
  type AudienceCandidate,
  type ClaimedDelivery,
  type DeliveryFailure,
  type DeliveryStatus,
  type Recipient,
  type ResolvedAudience,
} from '../domain/announcement';
import { AnnouncementDispatcher } from './announcement-dispatcher';
import { CreateAnnouncement, GetAnnouncement, ListAnnouncements, PreviewAnnouncement, SendAnnouncement, SendTestAnnouncement, UpdateAnnouncement } from './announcement-use-cases';
import type { AnnouncementDraftFields, AnnouncementRepository, DeliveryOutcome } from './ports';

const runner = {
  run: <T>(_tenantId: string, work: () => Promise<T>) => work(),
  runAsUser: <T>(_userId: string, work: () => Promise<T>) => work(),
  runAsSystem: <T>(work: () => Promise<T>) => work(),
};

const TENANT_A = '00000000-0000-4000-8000-00000000000a';
const TENANT_B = '00000000-0000-4000-8000-00000000000b';
const UNKNOWN_TENANT = '00000000-0000-4000-8000-0000000000ff';

interface Row {
  id: string;
  announcementId: string;
  tenantId: string;
  email: string;
  status: DeliveryStatus;
  attempts: number;
  lockedUntil: Date | null;
  error: string | null;
  updatedAt: Date;
}

/** Same rules as the Drizzle adapter, in memory; `audience` is what the next resolution returns. */
class InMemoryAnnouncements implements AnnouncementRepository {
  readonly items = new Map<string, Announcement>();
  readonly deliveries: Row[] = [];
  audience: ResolvedAudience = { recipients: [], companies: 0 };
  readonly resolved: AnnouncementAudience[] = [];
  private ids = 0;

  async list(filter: { status?: AnnouncementStatus }, paging: { limit: number; offset: number }) {
    const all = [...this.items.values()].filter((item) => !filter.status || item.status === filter.status);
    return { items: all.slice(paging.offset, paging.offset + paging.limit), total: all.length };
  }
  async findById(id: string) {
    const item = this.items.get(id);
    return item ? { ...item } : null;
  }
  async insert(announcement: Announcement) {
    this.items.set(announcement.id, { ...announcement });
  }
  async updateDraft(id: string, fields: AnnouncementDraftFields, now: Date) {
    const item = this.items.get(id)!;
    if (item.status === 'draft') this.items.set(id, { ...item, ...fields, updatedAt: now });
  }
  async existingTenantIds(ids: readonly string[]) {
    return ids.filter((id) => id !== UNKNOWN_TENANT);
  }
  async resolveAudience(audience: AnnouncementAudience, _plans: readonly Plan[]) {
    this.resolved.push(audience);
    return this.audience;
  }
  async startSending(id: string, recipients: readonly Recipient[], by: string, now: Date) {
    for (const recipient of recipients) {
      if (this.deliveries.some((row) => row.announcementId === id && row.email === recipient.email)) continue;
      this.deliveries.push({ id: `d${++this.ids}`, announcementId: id, tenantId: recipient.tenantId, email: recipient.email, status: 'pending', attempts: 0, lockedUntil: null, error: null, updatedAt: now });
    }
    const item = this.items.get(id)!;
    this.items.set(id, { ...item, status: 'sending', sendRequestedBy: by, sendRequestedAt: now, recipients: this.deliveries.filter((row) => row.announcementId === id).length });
  }
  async failures(id: string): Promise<DeliveryFailure[]> {
    return this.deliveries
      .filter((row) => row.announcementId === id && (row.status === 'failed' || (row.status === 'pending' && row.error)))
      .map((row) => ({ tenantId: row.tenantId, tenantName: null, email: row.email, status: row.status, attempts: row.attempts, error: row.error, updatedAt: row.updatedAt }));
  }
  async claimDeliveries(limit: number, now: Date, lockedUntil: Date): Promise<ClaimedDelivery[]> {
    const due = this.deliveries
      .filter((row) => row.status === 'pending' && this.items.get(row.announcementId)?.status === 'sending' && (!row.lockedUntil || row.lockedUntil <= now))
      .slice(0, limit);
    return due.map((row) => {
      row.lockedUntil = lockedUntil;
      const item = this.items.get(row.announcementId)!;
      return { id: row.id, announcementId: row.announcementId, email: row.email, attempts: row.attempts, subject: item.subject, body: item.body };
    });
  }
  async recordDelivery(id: string, outcome: DeliveryOutcome, now: Date) {
    const row = this.deliveries.find((candidate) => candidate.id === id && candidate.status === 'pending')!;
    row.attempts++;
    row.status = outcome.status;
    row.error = outcome.status === 'sent' ? null : outcome.error;
    row.lockedUntil = outcome.status === 'pending' ? outcome.retryAt : null;
    row.updatedAt = now;
  }
  async refreshProgress(now: Date, ids?: readonly string[]) {
    for (const item of this.items.values()) {
      if (item.status !== 'sending' || (ids && !ids.includes(item.id))) continue;
      const rows = this.deliveries.filter((row) => row.announcementId === item.id);
      const sent = rows.filter((row) => row.status === 'sent').length;
      const failed = rows.filter((row) => row.status === 'failed').length;
      const pending = rows.length - sent - failed;
      const status: AnnouncementStatus = pending > 0 ? 'sending' : sent === 0 && failed > 0 ? 'failed' : 'sent';
      this.items.set(item.id, { ...item, sent, failed, status, sentAt: pending > 0 ? null : now, updatedAt: now });
    }
  }
}

class FakeSender {
  readonly sent: EmailMessage[] = [];
  /** Addresses that fail (every attempt). */
  readonly failing = new Set<string>();
  async send(message: EmailMessage): Promise<EmailSendResult> {
    const to = String(message.to);
    if (this.failing.has(to)) return { success: false, provider: 'none', error: 'mailbox\nunavailable' };
    this.sent.push(message);
    return { success: true, provider: 'fake' };
  }
}

function setup() {
  const { catalog } = testCatalog([planFixture('default', { isDefault: true }), planFixture('pro', { name: 'Pro' })]);
  const repository = new InMemoryAnnouncements();
  const sender = new FakeSender();
  const audit: AuditEntry[] = [];
  const logger = { record: async (entry: AuditEntry) => void audit.push(entry), recordDetached: async () => undefined };
  let now = new Date('2026-12-01T12:00:00Z');
  let ids = 0;
  const clock = { newId: () => `00000000-0000-4000-8000-${String(++ids).padStart(12, '0')}`, now: () => now };
  let wakes = 0;
  const slept: number[] = [];
  const dispatcher = new AnnouncementDispatcher({
    runner,
    repository,
    sender,
    log: () => undefined,
    batchSize: 2,
    batchPauseMs: 1_500,
    claimMs: 60_000,
    pollMs: 0,
    retryDelayMs: 600_000,
    clock: () => now,
    sleep: async (ms) => void slept.push(ms),
  });
  return {
    repository,
    sender,
    audit,
    dispatcher,
    slept,
    advance: (ms: number) => (now = new Date(now.getTime() + ms)),
    wakes: () => wakes,
    list: new ListAnnouncements(runner, repository),
    get: new GetAnnouncement(runner, repository, catalog),
    create: new CreateAnnouncement(runner, repository, catalog, logger, clock),
    update: new UpdateAnnouncement(runner, repository, catalog, logger, () => now),
    preview: new PreviewAnnouncement(runner, repository),
    test: new SendTestAnnouncement(runner, repository, sender, logger),
    send: new SendAnnouncement(runner, repository, catalog, logger, () => void wakes++, () => now),
  };
}

const recipients = (...emails: string[]): ResolvedAudience => ({ recipients: emails.map((email, index) => ({ tenantId: index % 2 ? TENANT_B : TENANT_A, userId: null, email })), companies: Math.min(2, emails.length) });
const draft = { subject: 'Manutenção programada', body: 'A plataforma ficará fora do ar no domingo.', audience: 'all_active' as const };

describe('announcement drafts', () => {
  it('creates a draft for every active company by default (owners only, suspended excluded) and audits it without the body', async () => {
    const s = setup();
    const { announcement, replayed } = await s.create.execute({ ...draft, includeSuspended: true, planKeys: ['pro'] }, 'user_admin');

    assert.equal(replayed, false);
    assert.deepEqual([announcement.status, announcement.audience, announcement.recipientRoles, announcement.includeSuspended, announcement.planKeys], ['draft', 'all_active', 'owners', false, []]);
    assert.equal(s.audit[0]!.action, 'admin.announcement.created');
    assert.equal(s.audit[0]!.tenantId, null);
    assert.equal(s.audit[0]!.changes?.body, undefined);
  });

  it('replays a create with the same Idempotency-Key', async () => {
    const s = setup();
    const first = await s.create.execute(draft, 'user_admin', 'key-123456');
    const second = await s.create.execute({ ...draft, subject: 'Outro' }, 'user_admin', 'key-123456');
    assert.equal(second.replayed, true);
    assert.equal(second.announcement.id, first.announcement.id);
    assert.equal(s.repository.items.size, 1);
  });

  it('refuses an incomplete or unknown audience', async () => {
    const s = setup();
    await assert.rejects(s.create.execute({ ...draft, audience: 'plan' }, 'u'), ValidationError);
    await assert.rejects(s.create.execute({ ...draft, audience: 'plan', planKeys: ['gold'] }, 'u'), /unknown plan gold/);
    await assert.rejects(s.create.execute({ ...draft, audience: 'tenants', tenantIds: [TENANT_A, UNKNOWN_TENANT] }, 'u'), /unknown company/);
    const { announcement } = await s.create.execute({ ...draft, audience: 'tenants', tenantIds: [TENANT_A, TENANT_A], recipientRoles: 'owners_admins', includeSuspended: true }, 'u');
    assert.deepEqual([announcement.tenantIds, announcement.includeSuspended], [[TENANT_A], true]);
  });

  it('updates only drafts, audits what changed and keeps the audience valid', async () => {
    const s = setup();
    const { announcement } = await s.create.execute(draft, 'u');
    const updated = await s.update.execute(announcement.id, { audience: 'plan', planKeys: ['pro'], body: 'Novo texto' });
    assert.deepEqual([updated.audience, updated.planKeys, updated.body], ['plan', ['pro'], 'Novo texto']);
    assert.deepEqual(s.audit[1]!.changes, { audience: { before: 'all_active', after: 'plan' }, planKeys: { before: [], after: ['pro'] } });
    await assert.rejects(s.update.execute(announcement.id, { audience: 'tenants' }), ValidationError);

    s.repository.audience = recipients('a@x.com');
    await s.send.execute(announcement.id, 'u', { expectedRecipients: 1 });
    await assert.rejects(s.update.execute(announcement.id, { subject: 'Tarde demais' }), ConflictError);
  });

  it('shows the audience size of a draft and previews the e-mail without sending', async () => {
    const s = setup();
    const { announcement } = await s.create.execute({ ...draft, body: 'Olá **lojista**' }, 'u');
    s.repository.audience = recipients('a@x.com', 'b@x.com', 'c@x.com');
    const detail = await s.get.execute(announcement.id);
    assert.deepEqual(detail.audienceSize, { companies: 2, emails: 3 });

    const preview = await s.preview.execute(announcement.id);
    assert.equal(preview.subject, 'Manutenção programada');
    assert.ok(preview.html.includes('<strong>lojista</strong>'));
    assert.equal(s.sender.sent.length, 0);
    await assert.rejects(s.get.execute('00000000-0000-4000-8000-999999999999'), NotFoundError);
    assert.equal((await s.list.execute({ status: 'draft' })).total, 1);
    await assert.rejects(s.list.execute({ status: 'archived' }), ValidationError);
  });

  it('sends a test only to the calling admin, marked [TESTE]', async () => {
    const s = setup();
    const { announcement } = await s.create.execute(draft, 'u');
    s.repository.audience = recipients('owner@x.com');
    assert.deepEqual(await s.test.execute(announcement.id, { email: 'admin@ponteguai.com' }), { sentTo: 'admin@ponteguai.com' });
    assert.deepEqual(s.sender.sent.map((message) => [message.to, message.subject]), [['admin@ponteguai.com', '[TESTE] Manutenção programada']]);
    assert.equal(s.repository.deliveries.length, 0);
    assert.equal(s.audit.at(-1)!.action, 'admin.announcement.test_sent');
    await assert.rejects(s.test.execute(announcement.id, { email: null }), BusinessRuleError);
    s.sender.failing.add('admin@ponteguai.com');
    await assert.rejects(s.test.execute(announcement.id, { email: 'admin@ponteguai.com' }), BusinessRuleError);
  });
});

describe('sending an announcement', () => {
  it('requires the confirmed audience size, starts once and replays a second call', async () => {
    const s = setup();
    const { announcement } = await s.create.execute(draft, 'u');
    s.repository.audience = { recipients: [], companies: 0 };
    await assert.rejects(s.send.execute(announcement.id, 'u', { expectedRecipients: 1 }), BusinessRuleError);

    s.repository.audience = recipients('a@x.com', 'b@x.com');
    await assert.rejects(s.send.execute(announcement.id, 'u', { expectedRecipients: 3 }), /audience changed: it now has 2 e-mail/);
    assert.equal(s.repository.deliveries.length, 0);

    const first = await s.send.execute(announcement.id, 'user_admin', { expectedRecipients: 2 });
    assert.equal(first.replayed, false);
    assert.deepEqual([first.announcement.status, first.announcement.counts], ['sending', { recipients: 2, sent: 0, failed: 0, pending: 2 }]);
    assert.equal(s.wakes(), 1);
    assert.equal(s.audit.at(-1)!.action, 'admin.announcement.send_started');
    assert.deepEqual(s.audit.at(-1)!.changes, { status: { before: 'draft', after: 'sending' }, recipients: { after: 2 }, companies: { after: 2 } });

    s.repository.audience = recipients('a@x.com', 'b@x.com', 'c@x.com');
    const again = await s.send.execute(announcement.id, 'user_admin', { expectedRecipients: 3 });
    assert.equal(again.replayed, true);
    assert.equal(s.repository.deliveries.length, 2, 'nothing was added');
    assert.equal(s.wakes(), 1);
  });

  it('delivers in batches with a pause, then marks it sent; running again sends nothing twice', async () => {
    const s = setup();
    const { announcement } = await s.create.execute(draft, 'u');
    s.repository.audience = recipients('a@x.com', 'b@x.com', 'c@x.com');
    await s.send.execute(announcement.id, 'u', { expectedRecipients: 3 });

    assert.equal(await s.dispatcher.runOnce(), 3);
    assert.deepEqual(s.sender.sent.map((message) => message.to), ['a@x.com', 'b@x.com', 'c@x.com']);
    assert.ok(s.sender.sent[0]!.text.includes('Você recebe este aviso por ser responsável por uma loja na Ponteguai.'));
    assert.deepEqual(s.slept, [1_500, 1_500], 'a pause after each batch of 2');
    const detail = await s.get.execute(announcement.id);
    assert.deepEqual([detail.status, detail.counts, detail.audienceSize], ['sent', { recipients: 3, sent: 3, failed: 0, pending: 0 }, null]);
    assert.ok(detail.sentAt);

    assert.equal(await s.dispatcher.runOnce(), 0);
    assert.equal(s.sender.sent.length, 3);
  });

  it('resumes after a crash: a claim that was never recorded expires and is sent later', async () => {
    const s = setup();
    const { announcement } = await s.create.execute(draft, 'u');
    s.repository.audience = recipients('a@x.com', 'b@x.com');
    await s.send.execute(announcement.id, 'u', { expectedRecipients: 2 });
    // A process claimed both and died before sending
    await s.repository.claimDeliveries(2, new Date('2026-12-01T12:00:00Z'), new Date('2026-12-01T12:01:00Z'));

    assert.equal(await s.dispatcher.runOnce(), 0, 'still claimed');
    s.advance(61_000);
    assert.equal(await s.dispatcher.runOnce(), 2);
    assert.equal((await s.get.execute(announcement.id)).status, 'sent');
  });

  it('retries a failing address later, then records it as failed; all failed means the announcement failed', async () => {
    const s = setup();
    const { announcement } = await s.create.execute(draft, 'u');
    s.repository.audience = recipients('bad@x.com');
    s.sender.failing.add('bad@x.com');
    await s.send.execute(announcement.id, 'u', { expectedRecipients: 1 });

    assert.equal(await s.dispatcher.runOnce(), 1);
    let detail = await s.get.execute(announcement.id);
    assert.equal(detail.status, 'sending');
    assert.deepEqual(detail.failures.map((failure) => [failure.status, failure.attempts, failure.error]), [['pending', 1, 'mailbox unavailable']]);
    assert.equal(await s.dispatcher.runOnce(), 0, 'not retried before the delay');

    for (let attempt = 2; attempt <= 3; attempt++) {
      s.advance(600_000);
      assert.equal(await s.dispatcher.runOnce(), 1);
    }
    detail = await s.get.execute(announcement.id);
    assert.deepEqual([detail.status, detail.counts.failed, detail.failures[0]!.status, detail.failures[0]!.attempts], ['failed', 1, 'failed', 3]);
    s.advance(600_000);
    assert.equal(await s.dispatcher.runOnce(), 0);
  });

  it('a partial failure still ends as sent, with the failures listed', async () => {
    const s = setup();
    const { announcement } = await s.create.execute(draft, 'u');
    s.repository.audience = recipients('ok@x.com', 'bad@x.com');
    s.sender.failing.add('bad@x.com');
    await s.send.execute(announcement.id, 'u', { expectedRecipients: 2 });
    for (let round = 0; round < 3; round++) {
      await s.dispatcher.runOnce();
      s.advance(600_000);
    }
    const detail = await s.get.execute(announcement.id);
    assert.deepEqual([detail.status, detail.counts], ['sent', { recipients: 2, sent: 1, failed: 1, pending: 0 }]);
    assert.deepEqual(detail.failures.map((failure) => failure.email), ['bad@x.com']);
    assert.equal(s.sender.sent.length, 1);
  });

  it('wake() never runs two rounds at once and never throws', async () => {
    const s = setup();
    let rounds = 0;
    const failing = new AnnouncementDispatcher({
      runner,
      repository: { refreshProgress: async () => void rounds++, claimDeliveries: async () => Promise.reject(new Error('db down')) } as unknown as AnnouncementRepository,
      sender: s.sender,
      log: () => undefined,
      batchSize: 1,
      batchPauseMs: 0,
      claimMs: 1,
      pollMs: 0,
      retryDelayMs: 1,
    });
    failing.wake();
    failing.wake();
    failing.wake();
    await failing.stop();
    assert.ok(rounds >= 1 && rounds <= 2, String(rounds));
  });
});

describe('recipient resolution', () => {
  const at = (day: number) => new Date(`2026-01-${String(day).padStart(2, '0')}T00:00:00Z`);
  const candidates: AudienceCandidate[] = [
    { tenantId: TENANT_A, tenantStatus: 'active', planKey: 'default', userId: 'u1', email: 'Dono@Loja.com ', role: 'owner', joinedAt: at(1) },
    { tenantId: TENANT_A, tenantStatus: 'active', planKey: 'default', userId: 'u2', email: 'admin@loja.com', role: 'admin', joinedAt: at(2) },
    { tenantId: TENANT_A, tenantStatus: 'active', planKey: 'default', userId: 'u3', email: 'staff@loja.com', role: 'staff', joinedAt: at(2) },
    { tenantId: TENANT_A, tenantStatus: 'active', planKey: 'default', userId: 'u4', email: 'sem-arroba', role: 'owner', joinedAt: at(3) },
    { tenantId: TENANT_B, tenantStatus: 'active', planKey: 'pro', userId: 'u5', email: 'admin@loja.com', role: 'owner', joinedAt: at(4) },
    { tenantId: TENANT_B, tenantStatus: 'active', planKey: 'pro', userId: 'u1', email: 'dono@loja.com', role: 'owner', joinedAt: at(5) },
    { tenantId: UNKNOWN_TENANT, tenantStatus: 'suspended', planKey: 'pro', userId: 'u6', email: 'suspensa@loja.com', role: 'owner', joinedAt: at(1) },
  ];
  const audience = (overrides: Partial<AnnouncementAudience>): AnnouncementAudience => ({ audience: 'all_active', planKeys: [], tenantIds: [], recipientRoles: 'owners', includeSuspended: false, ...overrides });

  it('all active companies: owners only, one e-mail per address, suspended companies and unusable addresses left out', () => {
    const resolved = pickRecipients(candidates, audience({ includeSuspended: true }));
    assert.deepEqual(resolved.recipients, [
      { tenantId: TENANT_B, userId: 'u5', email: 'admin@loja.com' },
      { tenantId: TENANT_A, userId: 'u1', email: 'dono@loja.com' },
    ]);
    assert.equal(resolved.companies, 2);
  });

  it('owners and admins: an address shared by an owner and an admin is attributed to the owner membership', () => {
    const resolved = pickRecipients(candidates, audience({ recipientRoles: 'owners_admins' }));
    assert.deepEqual(resolved.recipients, [
      { tenantId: TENANT_B, userId: 'u5', email: 'admin@loja.com' },
      { tenantId: TENANT_A, userId: 'u1', email: 'dono@loja.com' },
    ]);
    const onlyA = pickRecipients(candidates, audience({ audience: 'tenants', tenantIds: [TENANT_A], recipientRoles: 'owners_admins' }));
    assert.deepEqual([onlyA.recipients.map((recipient) => recipient.userId), onlyA.companies], [['u2', 'u1'], 1]);
  });

  it('by plan, and suspended companies only when asked', () => {
    assert.deepEqual(pickRecipients(candidates, audience({ audience: 'plan', planKeys: ['pro'] })).recipients.map((recipient) => recipient.email), ['admin@loja.com', 'dono@loja.com']);
    const withSuspended = pickRecipients(candidates, audience({ audience: 'plan', planKeys: ['pro'], includeSuspended: true }));
    assert.deepEqual([withSuspended.recipients.length, withSuspended.companies], [3, 2]);
    assert.deepEqual(pickRecipients(candidates, audience({ audience: 'tenants', tenantIds: [UNKNOWN_TENANT] })), { recipients: [], companies: 0 });
  });
});
