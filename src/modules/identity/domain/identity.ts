import { createHash, randomBytes } from 'node:crypto';
import { ForbiddenError, ValidationError } from '../../../shared/domain/errors';
import { can, type Role } from '../../../shared/domain/access';

export interface User {
  id: string;
  clerkUserId: string;
  email: string | null;
  emailVerified: boolean;
  name: string | null;
  createdAt: Date;
  deletedAt: Date | null;
}

/** User attributes as reported by Clerk (API or webhook). */
export interface ClerkUserData {
  clerkUserId: string;
  email: string | null;
  emailVerified: boolean;
  name: string | null;
}

export interface Membership {
  id: string;
  tenantId: string;
  userId: string;
  role: Role;
  createdAt: Date;
}

export interface Member extends Membership {
  email: string | null;
  name: string | null;
}

export interface UserTenant {
  tenantId: string;
  tenantName: string;
  role: Role;
  /** Whether the company opted in to AI clients; only filled by the repository (the MCP server reads it, `GET /me` does not show it). */
  aiAccessEnabled?: boolean;
}

export type InviteRole = Exclude<Role, 'owner'>;

export interface Invitation {
  id: string;
  tenantId: string;
  email: string;
  role: InviteRole;
  tokenHash: string;
  invitedBy: string;
  expiresAt: Date;
  acceptedAt: Date | null;
  revokedAt: Date | null;
  createdAt: Date;
}

export const INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_OWNED_TENANTS = 5;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function normalizeEmail(raw: unknown): string {
  if (typeof raw !== 'string') throw new ValidationError('email must be a string');
  const email = raw.trim().toLowerCase();
  if (email.length > 254 || !EMAIL_RE.test(email)) throw new ValidationError('email is invalid');
  return email;
}

export function hashInvitationToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function newInvitationToken(): { token: string; tokenHash: string } {
  const token = randomBytes(32).toString('base64url');
  return { token, tokenHash: hashInvitationToken(token) };
}

export function isInvitationUsable(invitation: Invitation, now: Date): boolean {
  return invitation.acceptedAt === null && invitation.revokedAt === null && invitation.expiresAt.getTime() > now.getTime();
}

/** Only owners may grant or revoke the owner role; everyone else needs `team:manage`. */
export function assertCanAssignRole(actor: Role, target: Role, next: Role): void {
  if (!can(actor, 'team:manage')) throw new ForbiddenError();
  if ((next === 'owner' || target === 'owner') && actor !== 'owner') {
    throw new ForbiddenError('Only an owner can grant or change the owner role');
  }
}

export function assertCanRemove(actor: Role, target: Role, isSelf: boolean): void {
  if (isSelf) return;
  if (!can(actor, 'team:manage')) throw new ForbiddenError();
  if (target === 'owner' && actor !== 'owner') throw new ForbiddenError('Only an owner can remove an owner');
}
