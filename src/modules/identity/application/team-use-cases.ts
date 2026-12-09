import { randomUUID } from 'node:crypto';
import type { TenantTransactionRunner } from '../../../shared/application/tenant-transaction-runner.port';
import type { EntitlementChecker } from '../../../shared/application/entitlements.port';
import { isRole, type Actor, type Role } from '../../../shared/domain/access';
import {
  BusinessRuleError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '../../../shared/domain/errors';
import { assertUuid } from '../../../shared/domain/validation';
import { NO_AUDIT, type AuditLogger } from '../../audit/application/audit';
import { AUDIT_ACTIONS, maskEmail } from '../../audit/domain/audit';
import {
  INVITATION_TTL_MS,
  assertCanAssignRole,
  assertCanRemove,
  hashInvitationToken,
  isInvitationUsable,
  newInvitationToken,
  normalizeEmail,
  type Invitation,
  type InviteRole,
  type Member,
  type User,
} from '../domain/identity';
import type { InvitationRepository, MembershipRepository, TeamNotifier } from './ports';

interface Clock {
  newId: () => string;
  now: () => Date;
}

const defaultClock: Clock = { newId: randomUUID, now: () => new Date() };

function requireRole(value: unknown): Role {
  if (!isRole(value)) throw new ValidationError('role must be one of: owner, admin, operator, support');
  return value;
}

export class ListMembers {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly memberships: MembershipRepository,
  ) {}

  execute(actor: Actor): Promise<Member[]> {
    return this.runner.run(actor.tenantId, () => this.memberships.list());
  }
}

export class ChangeMemberRole {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly memberships: MembershipRepository,
    private readonly audit: AuditLogger = NO_AUDIT,
  ) {}

  async execute(actor: Actor, membershipId: string, roleInput: unknown): Promise<{ id: string; role: Role }> {
    assertUuid(membershipId, 'membershipId');
    const next = requireRole(roleInput);

    return this.runner.run(actor.tenantId, async () => {
      const target = await this.memberships.findById(membershipId);
      if (!target) throw new NotFoundError('Member', membershipId);

      assertCanAssignRole(actor.role, target.role, next);
      if (target.role === 'owner' && next !== 'owner' && (await this.memberships.lockAndCountOwners()) <= 1) {
        throw new BusinessRuleError('a tenant needs at least one owner');
      }

      await this.memberships.updateRole(target.id, next);
      await this.audit.record({
        tenantId: actor.tenantId,
        action: AUDIT_ACTIONS.memberRoleChanged,
        entityType: 'member',
        entityId: target.id,
        summary: `Member role changed from ${target.role} to ${next}`,
        changes: { userId: { before: target.userId, after: target.userId }, role: { before: target.role, after: next } },
      });
      return { id: target.id, role: next };
    });
  }
}

export class RemoveMember {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly memberships: MembershipRepository,
    private readonly audit: AuditLogger = NO_AUDIT,
  ) {}

  async execute(actor: Actor, membershipId: string): Promise<void> {
    assertUuid(membershipId, 'membershipId');

    return this.runner.run(actor.tenantId, async () => {
      const target = await this.memberships.findById(membershipId);
      if (!target) throw new NotFoundError('Member', membershipId);

      assertCanRemove(actor.role, target.role, target.userId === actor.userId);
      if (target.role === 'owner' && (await this.memberships.lockAndCountOwners()) <= 1) {
        throw new BusinessRuleError('a tenant needs at least one owner');
      }
      await this.memberships.delete(target.id);
      await this.audit.record({
        tenantId: actor.tenantId,
        action: AUDIT_ACTIONS.memberRemoved,
        entityType: 'member',
        entityId: target.id,
        summary: target.userId === actor.userId ? 'Member left the tenant' : `Member (${target.role}) removed`,
        changes: { userId: { before: target.userId }, role: { before: target.role } },
      });
    });
  }
}

export interface InvitationView {
  id: string;
  email: string;
  role: InviteRole;
  expiresAt: Date;
  createdAt: Date;
}

const toView = (invitation: Invitation): InvitationView => ({
  id: invitation.id,
  email: invitation.email,
  role: invitation.role,
  expiresAt: invitation.expiresAt,
  createdAt: invitation.createdAt,
});

export class InviteMember {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly memberships: MembershipRepository,
    private readonly invitations: InvitationRepository,
    private readonly clock: Clock = defaultClock,
    private readonly notifier: TeamNotifier | null = null,
    private readonly entitlements: EntitlementChecker | null = null,
    private readonly audit: AuditLogger = NO_AUDIT,
  ) {}

  async execute(actor: Actor, input: { email: unknown; role: unknown }): Promise<InvitationView & { token: string }> {
    const email = normalizeEmail(input.email);
    const role = requireRole(input.role);
    if (role === 'owner') throw new ValidationError('owners are promoted from existing members, not invited');
    assertCanAssignRole(actor.role, role, role);

    const { token, tokenHash } = newInvitationToken();
    const now = this.clock.now();
    const invitation: Invitation = {
      id: this.clock.newId(),
      tenantId: actor.tenantId,
      email,
      role,
      tokenHash,
      invitedBy: actor.userId,
      expiresAt: new Date(now.getTime() + INVITATION_TTL_MS),
      acceptedAt: null,
      revokedAt: null,
      createdAt: now,
    };

    await this.runner.run(actor.tenantId, async () => {
      const members = await this.memberships.list();
      if (members.some((member) => member.email === email)) throw new ConflictError('this person is already a member');
      // Re-inviting replaces the previous pending invitation (and invalidates its link)
      await this.invitations.revokePendingForEmail(email, now);
      await this.entitlements?.assertCanAddMember(actor.tenantId);
      await this.invitations.insert(invitation);
      await this.audit.record({
        tenantId: actor.tenantId,
        action: AUDIT_ACTIONS.memberInvited,
        entityType: 'invitation',
        entityId: invitation.id,
        summary: `${maskEmail(email)} invited as ${role}`,
        changes: { role, emailMasked: maskEmail(email) },
      });
    });

    // The token is returned once and only its hash is stored.
    void this.notifier?.invitationCreated({
      tenantId: actor.tenantId,
      inviterUserId: actor.userId,
      email,
      role,
      token,
      expiresAt: invitation.expiresAt,
    });
    return { ...toView(invitation), token };
  }
}

export class ListInvitations {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly invitations: InvitationRepository,
    private readonly clock: Clock = defaultClock,
  ) {}

  async execute(actor: Actor): Promise<InvitationView[]> {
    const pending = await this.runner.run(actor.tenantId, () => this.invitations.listPending(this.clock.now()));
    return pending.map(toView);
  }
}

export class RevokeInvitation {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly invitations: InvitationRepository,
    private readonly clock: Clock = defaultClock,
    private readonly audit: AuditLogger = NO_AUDIT,
  ) {}

  async execute(actor: Actor, invitationId: string): Promise<void> {
    assertUuid(invitationId, 'invitationId');
    const revoked = await this.runner.run(actor.tenantId, async () => {
      const done = await this.invitations.revoke(invitationId, this.clock.now());
      if (done) {
        await this.audit.record({
          tenantId: actor.tenantId,
          action: AUDIT_ACTIONS.memberInvitationRevoked,
          entityType: 'invitation',
          entityId: invitationId,
          summary: 'Invitation revoked',
        });
      }
      return done;
    });
    if (!revoked) throw new NotFoundError('Invitation', invitationId);
  }
}

export class AcceptInvitation {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly memberships: MembershipRepository,
    private readonly invitations: InvitationRepository,
    private readonly clock: Clock = defaultClock,
    private readonly audit: AuditLogger = NO_AUDIT,
  ) {}

  async execute(user: User, token: unknown): Promise<{ tenantId: string; role: Role }> {
    if (!user.email || !user.emailVerified) {
      throw new ForbiddenError('Verify your email address before accepting an invitation');
    }
    // One generic message for every failure, so tokens and emails cannot be probed
    const invalid = () => new ValidationError('Invitation is invalid or has expired');
    if (typeof token !== 'string' || token.length < 20 || token.length > 200) throw invalid();

    const now = this.clock.now();
    const invitation = await this.runner.runAsSystem(() => this.invitations.findByTokenHash(hashInvitationToken(token)));
    if (!invitation || !isInvitationUsable(invitation, now) || invitation.email !== user.email) throw invalid();

    return this.runner.run(invitation.tenantId, async () => {
      if (!(await this.invitations.markAccepted(invitation.id, now))) throw invalid();

      const existing = await this.memberships.find(invitation.tenantId, user.id);
      if (existing) return { tenantId: invitation.tenantId, role: existing.role };

      await this.memberships.insert({
        id: this.clock.newId(),
        tenantId: invitation.tenantId,
        userId: user.id,
        role: invitation.role,
        createdAt: now,
      });
      await this.audit.record({
        tenantId: invitation.tenantId,
        action: AUDIT_ACTIONS.memberInvitationAccepted,
        entityType: 'member',
        entityId: user.id,
        summary: `Invitation accepted (${invitation.role})`,
        changes: { userId: { after: user.id }, role: { after: invitation.role } },
      });
      return { tenantId: invitation.tenantId, role: invitation.role };
    });
  }
}
