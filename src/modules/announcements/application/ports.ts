import type { Plan } from '../../billing/domain/plans';
import type { Announcement, AnnouncementAudience, AnnouncementStatus, ClaimedDelivery, DeliveryFailure, Recipient, ResolvedAudience } from '../domain/announcement';

export interface AnnouncementDraftFields extends AnnouncementAudience {
  subject: string;
  body: string;
}

export type DeliveryOutcome = { status: 'sent' } | { status: 'failed'; error: string } | { status: 'pending'; error: string; retryAt: Date };

/** Persistence of announcements and their deliveries. Every method runs in the system scope (platform-level tables). */
export interface AnnouncementRepository {
  list(filter: { status?: AnnouncementStatus }, paging: { limit: number; offset: number }): Promise<{ items: Announcement[]; total: number }>;
  /** `forUpdate` locks the row until the transaction ends (serializes concurrent sends of the same draft). */
  findById(id: string, options?: { forUpdate?: boolean }): Promise<Announcement | null>;
  insert(announcement: Announcement): Promise<void>;
  updateDraft(id: string, fields: AnnouncementDraftFields, now: Date): Promise<void>;
  /** The ids of `ids` that are real tenants. */
  existingTenantIds(ids: readonly string[]): Promise<string[]>;
  /** Owners (and admins) with an e-mail of the companies in the audience, one per address, suspended companies excluded unless asked. */
  resolveAudience(audience: AnnouncementAudience, plans: readonly Plan[]): Promise<ResolvedAudience>;
  /** Writes one pending delivery per recipient (an address already there is skipped) and moves the draft to `sending`. */
  startSending(id: string, recipients: readonly Recipient[], by: string, now: Date): Promise<void>;
  /** Failed deliveries, and pending ones that already failed an attempt; most recent first. */
  failures(id: string, limit: number): Promise<DeliveryFailure[]>;
  /**
   * Claims up to `limit` pending deliveries of announcements being sent whose claim is free or expired, oldest first,
   * and holds them until `lockedUntil` (another process skips them; after a crash the claim simply expires).
   */
  claimDeliveries(limit: number, now: Date, lockedUntil: Date): Promise<ClaimedDelivery[]>;
  /** Records one attempt; `pending` keeps the delivery for another attempt, not before `retryAt`. */
  recordDelivery(id: string, outcome: DeliveryOutcome, now: Date): Promise<void>;
  /** Recounts sent/failed of the announcements being sent (all of them when `ids` is omitted) and closes the ones with nothing pending. */
  refreshProgress(now: Date, ids?: readonly string[]): Promise<void>;
}

export const ANNOUNCEMENT_REPOSITORY = Symbol('AnnouncementRepository');
