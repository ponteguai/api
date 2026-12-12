import { z } from 'zod';
import { PLAN_KEY_PATTERN } from '../../billing/domain/plans';

export const ANNOUNCEMENT_AUDIENCES = ['all_active', 'plan', 'tenants'] as const;
export type AnnouncementAudienceKind = (typeof ANNOUNCEMENT_AUDIENCES)[number];

export const RECIPIENT_ROLES = ['owners', 'owners_admins'] as const;
export type RecipientRoles = (typeof RECIPIENT_ROLES)[number];

export const ANNOUNCEMENT_STATUSES = ['draft', 'sending', 'sent', 'failed'] as const;
export type AnnouncementStatus = (typeof ANNOUNCEMENT_STATUSES)[number];

export const DELIVERY_STATUSES = ['pending', 'sent', 'failed'] as const;
export type DeliveryStatus = (typeof DELIVERY_STATUSES)[number];

/** Who receives it. `includeSuspended` only applies to `plan` and `tenants`: "all active" never includes suspended companies. */
export interface AnnouncementAudience {
  audience: AnnouncementAudienceKind;
  planKeys: string[];
  tenantIds: string[];
  recipientRoles: RecipientRoles;
  includeSuspended: boolean;
}

export interface Announcement extends AnnouncementAudience {
  id: string;
  subject: string;
  body: string;
  status: AnnouncementStatus;
  /** Clerk user id of the admin who wrote the draft. */
  createdBy: string;
  sendRequestedBy: string | null;
  sendRequestedAt: Date | null;
  /** When the last delivery finished (status `sent` or `failed`). */
  sentAt: Date | null;
  recipients: number;
  sent: number;
  failed: number;
  createdAt: Date;
  updatedAt: Date;
}

/** One address to e-mail: deduplicated by e-mail across companies (someone owning two companies gets it once). */
export interface Recipient {
  tenantId: string;
  userId: string | null;
  email: string;
}

/** The resolved audience: the addresses, and how many companies they cover. */
export interface ResolvedAudience {
  recipients: Recipient[];
  companies: number;
}

/** A membership that may receive the announcement, as read from the database (already narrowed by the query). */
export interface AudienceCandidate {
  tenantId: string;
  tenantStatus: string;
  /** The tenant's effective plan (paid while entitled, otherwise the default plan). */
  planKey: string;
  userId: string | null;
  email: string | null;
  role: string;
  joinedAt: Date;
}

const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Applies the audience rules to the candidates: the chosen companies (all, by effective plan, or by id), active ones only
 * unless `includeSuspended` (never for "all active"), owners (and admins when asked) with a usable e-mail. An address
 * shared by several memberships gets one e-mail, attributed to an owner membership first, then the oldest one.
 * `companies` counts every company reached, including those whose only address is shared with another company.
 */
export function pickRecipients(candidates: readonly AudienceCandidate[], audience: AnnouncementAudience): ResolvedAudience {
  const roles = audience.recipientRoles === 'owners' ? ['owner'] : ['owner', 'admin'];
  const allowSuspended = audience.includeSuspended && audience.audience !== 'all_active';
  const plans = new Set(audience.planKeys);
  const tenants = new Set(audience.tenantIds.map((id) => id.toLowerCase()));
  const rank = (candidate: AudienceCandidate) => [candidate.role === 'owner' ? 0 : 1, candidate.joinedAt.getTime()] as const;

  const byEmail = new Map<string, AudienceCandidate & { email: string }>();
  const companies = new Set<string>();
  for (const candidate of candidates) {
    if (!roles.includes(candidate.role)) continue;
    if (candidate.tenantStatus !== 'active' && !(allowSuspended && candidate.tenantStatus === 'suspended')) continue;
    if (audience.audience === 'plan' && !plans.has(candidate.planKey)) continue;
    if (audience.audience === 'tenants' && !tenants.has(candidate.tenantId.toLowerCase())) continue;
    const email = (candidate.email ?? '').trim().toLowerCase();
    if (email.length > 320 || !EMAIL_SHAPE.test(email)) continue;
    companies.add(candidate.tenantId);
    const current = byEmail.get(email);
    if (current) {
      const [a, b] = [rank(candidate), rank(current)];
      if (a[0] > b[0] || (a[0] === b[0] && a[1] >= b[1])) continue;
    }
    byEmail.set(email, { ...candidate, email });
  }
  const recipients = [...byEmail.values()]
    .map(({ tenantId, userId, email }): Recipient => ({ tenantId, userId, email }))
    .sort((a, b) => (a.email < b.email ? -1 : a.email > b.email ? 1 : 0));
  return { recipients, companies: companies.size };
}

/** A delivery that failed (for good, or still being retried), for the admin's failure list. */
export interface DeliveryFailure {
  tenantId: string;
  tenantName: string | null;
  email: string;
  status: DeliveryStatus;
  attempts: number;
  error: string | null;
  updatedAt: Date;
}

/** A delivery claimed by the dispatcher, with what it needs to render the e-mail. */
export interface ClaimedDelivery {
  id: string;
  announcementId: string;
  email: string;
  attempts: number;
  subject: string;
  body: string;
}

/** Attempts per address before it is marked `failed` (each attempt already goes through every e-mail provider). */
export const MAX_DELIVERY_ATTEMPTS = 3;

const subject = z
  .string()
  .trim()
  .min(3)
  .max(150)
  .refine((value) => !/[\r\n]/.test(value), 'subject must be a single line');
const body = z.string().trim().min(1).max(20_000);
const planKeys = z.array(z.string().regex(PLAN_KEY_PATTERN, 'not a plan key')).max(20);
const tenantIds = z.array(z.uuid()).max(500);
const audience = z.enum(ANNOUNCEMENT_AUDIENCES);
const recipientRoles = z.enum(RECIPIENT_ROLES);

export const createAnnouncementSchema = z.strictObject({
  subject,
  body,
  audience,
  planKeys: planKeys.optional(),
  tenantIds: tenantIds.optional(),
  recipientRoles: recipientRoles.optional(),
  includeSuspended: z.boolean().optional(),
});
export type CreateAnnouncementInput = z.infer<typeof createAnnouncementSchema>;

export const updateAnnouncementSchema = z
  .strictObject({
    subject: subject.optional(),
    body: body.optional(),
    audience: audience.optional(),
    planKeys: planKeys.optional(),
    tenantIds: tenantIds.optional(),
    recipientRoles: recipientRoles.optional(),
    includeSuspended: z.boolean().optional(),
  })
  .refine((input) => Object.keys(input).length > 0, { message: 'nothing to change' });
export type UpdateAnnouncementInput = z.infer<typeof updateAnnouncementSchema>;

/** The number of e-mails the admin saw in the confirmation: the send is refused when the audience changed since. */
export const sendAnnouncementSchema = z.strictObject({ expectedRecipients: z.number().int().min(1).max(1_000_000) });
export type SendAnnouncementInput = z.infer<typeof sendAnnouncementSchema>;

/**
 * Normalizes an audience: lists that do not belong to the chosen kind are cleared, duplicates removed, and "all active"
 * never includes suspended companies. `problem` says what is missing when the audience is incomplete.
 */
export function normalizeAudience(input: AnnouncementAudience): { audience: AnnouncementAudience; problem: string | null } {
  const unique = (values: string[]) => [...new Set(values)];
  const normalized: AnnouncementAudience = {
    audience: input.audience,
    planKeys: input.audience === 'plan' ? unique(input.planKeys) : [],
    tenantIds: input.audience === 'tenants' ? unique(input.tenantIds.map((id) => id.toLowerCase())) : [],
    recipientRoles: input.recipientRoles,
    includeSuspended: input.audience === 'all_active' ? false : input.includeSuspended,
  };
  const problem =
    normalized.audience === 'plan' && normalized.planKeys.length === 0
      ? 'planKeys: choose at least one plan'
      : normalized.audience === 'tenants' && normalized.tenantIds.length === 0
        ? 'tenantIds: choose at least one company'
        : null;
  return { audience: normalized, problem };
}

/** Provider errors are kept short and single-line. */
export function describeDeliveryError(error: string | undefined): string {
  return (error ?? '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 500) || 'unknown error';
}
