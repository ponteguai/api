import type { Role } from '../../../shared/domain/access';
import type { ClerkUserData, Invitation, Member, Membership, User, UserTenant } from '../domain/identity';

export interface TokenVerifier {
  /** Throws UnauthenticatedError when the token is missing, expired, forged or issued for another app. */
  verify(token: string): Promise<{ clerkUserId: string }>;
}

export interface ClerkUserDirectory {
  fetch(clerkUserId: string): Promise<ClerkUserData | null>;
}

/**
 * Whether a signed-in Clerk user is one of the platform's own staff (Clerk `publicMetadata.role === "admin"`).
 * Implementations fail closed: when the answer cannot be established they throw UnavailableError, they never say `true`.
 */
export interface PlatformAdminChecker {
  isPlatformAdmin(clerkUserId: string): Promise<boolean>;
}

export interface UserRepository {
  findByClerkId(clerkUserId: string): Promise<User | null>;
  upsert(data: ClerkUserData, now: Date): Promise<User>;
  /** Removes personal data and flags the user as deleted. */
  markDeleted(clerkUserId: string, now: Date): Promise<User | null>;
}

export interface MembershipRepository {
  find(tenantId: string, userId: string): Promise<Membership | null>;
  /** `active` or `suspended` (by the platform), plus whether the company opted in to AI clients; null when the tenant is not visible to the caller. */
  tenantSuspension(
    tenantId: string,
  ): Promise<{ status: 'active' | 'suspended'; reason: string | null; suspendedAt: Date | null; aiAccessEnabled: boolean } | null>;
  findById(id: string): Promise<Membership | null>;
  listForUser(userId: string): Promise<UserTenant[]>;
  countOwnedBy(userId: string): Promise<number>;
  /** Members of the current tenant (excluding deleted users). */
  list(): Promise<Member[]>;
  /** Counts the tenant's owners while locking those rows, so concurrent demotions cannot remove the last one. */
  lockAndCountOwners(): Promise<number>;
  /** Throws ConflictError when the user is already a member. */
  insert(membership: Membership): Promise<void>;
  updateRole(id: string, role: Role): Promise<void>;
  delete(id: string): Promise<void>;
  deleteAllForUser(userId: string): Promise<void>;
}

/** Tells a person they were invited. Fire and forget: it never rejects and must not delay the request. */
export interface TeamNotifier {
  invitationCreated(info: {
    tenantId: string;
    inviterUserId: string;
    email: string;
    role: Role;
    token: string;
    expiresAt: Date;
  }): Promise<void>;
}

export interface InvitationRepository {
  insert(invitation: Invitation): Promise<void>;
  revokePendingForEmail(email: string, now: Date): Promise<void>;
  listPending(now: Date): Promise<Invitation[]>;
  revoke(id: string, now: Date): Promise<boolean>;
  /** System scope: invitations are looked up by token before the tenant is known. */
  findByTokenHash(tokenHash: string): Promise<Invitation | null>;
  /** Atomic: only succeeds while the invitation is pending and not expired. */
  markAccepted(id: string, now: Date): Promise<boolean>;
}

export const TOKEN_VERIFIER = Symbol('TokenVerifier');
export const TEAM_NOTIFIER = Symbol('TeamNotifier');
export const CLERK_USER_DIRECTORY = Symbol('ClerkUserDirectory');
export const PLATFORM_ADMIN_CHECKER = Symbol('PlatformAdminChecker');
export const USER_REPOSITORY = Symbol('UserRepository');
export const MEMBERSHIP_REPOSITORY = Symbol('MembershipRepository');
export const INVITATION_REPOSITORY = Symbol('InvitationRepository');
