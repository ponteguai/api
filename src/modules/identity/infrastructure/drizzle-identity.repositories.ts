import { Inject, Injectable } from '@nestjs/common';
import { and, asc, count, desc, eq, gt, isNull } from 'drizzle-orm';
import type { Role } from '../../../shared/domain/access';
import { ConflictError } from '../../../shared/domain/errors';
import { isUniqueViolation } from '../../../shared/infrastructure/persistence/pg-errors';
import * as schema from '../../../shared/infrastructure/persistence/schema';
import { TenantDatabase } from '../../../shared/infrastructure/persistence/tenant-database';
import type { InvitationRepository, MembershipRepository, UserRepository } from '../application/ports';
import type { ClerkUserData, Invitation, InviteRole, Member, Membership, User, UserTenant } from '../domain/identity';

type UserRow = typeof schema.users.$inferSelect;
type InvitationRow = typeof schema.invitations.$inferSelect;

const toUser = (row: UserRow): User => ({
  id: row.id,
  clerkUserId: row.clerkUserId,
  email: row.email,
  emailVerified: row.emailVerified,
  name: row.name,
  createdAt: row.createdAt,
  deletedAt: row.deletedAt,
});

const toInvitation = (row: InvitationRow): Invitation => ({ ...row, role: row.role as InviteRole });

@Injectable()
export class DrizzleUserRepository implements UserRepository {
  constructor(@Inject(TenantDatabase) private readonly db: TenantDatabase) {}

  async findByClerkId(clerkUserId: string): Promise<User | null> {
    const [row] = await this.db.tx.select().from(schema.users).where(eq(schema.users.clerkUserId, clerkUserId));
    return row ? toUser(row) : null;
  }

  async upsert(data: ClerkUserData, now: Date): Promise<User> {
    const profile = { email: data.email, emailVerified: data.emailVerified, name: data.name, updatedAt: now };
    const [row] = await this.db.tx
      .insert(schema.users)
      .values({ clerkUserId: data.clerkUserId, createdAt: now, ...profile })
      .onConflictDoUpdate({ target: schema.users.clerkUserId, set: profile })
      .returning();
    return toUser(row!);
  }

  async markDeleted(clerkUserId: string, now: Date): Promise<User | null> {
    const [row] = await this.db.tx
      .update(schema.users)
      .set({ email: null, name: null, emailVerified: false, deletedAt: now, updatedAt: now })
      .where(eq(schema.users.clerkUserId, clerkUserId))
      .returning();
    return row ? toUser(row) : null;
  }
}

@Injectable()
export class DrizzleMembershipRepository implements MembershipRepository {
  constructor(@Inject(TenantDatabase) private readonly db: TenantDatabase) {}

  async find(tenantId: string, userId: string): Promise<Membership | null> {
    const [row] = await this.db.tx
      .select()
      .from(schema.memberships)
      .where(and(eq(schema.memberships.tenantId, tenantId), eq(schema.memberships.userId, userId)));
    return row ? { ...row, role: row.role as Role } : null;
  }

  async tenantSuspension(tenantId: string) {
    const [row] = await this.db.tx
      .select({ status: schema.tenants.status, reason: schema.tenants.suspendedReason, suspendedAt: schema.tenants.suspendedAt, aiAccessEnabled: schema.tenants.aiAccessEnabled })
      .from(schema.tenants)
      .where(eq(schema.tenants.id, tenantId));
    return row
      ? { status: row.status === 'suspended' ? ('suspended' as const) : ('active' as const), reason: row.reason, suspendedAt: row.suspendedAt, aiAccessEnabled: row.aiAccessEnabled }
      : null;
  }

  async findById(id: string): Promise<Membership | null> {
    const [row] = await this.db.tx.select().from(schema.memberships).where(eq(schema.memberships.id, id));
    return row ? { ...row, role: row.role as Role } : null;
  }

  async listForUser(userId: string): Promise<UserTenant[]> {
    const rows = await this.db.tx
      .select({ tenantId: schema.memberships.tenantId, tenantName: schema.tenants.name, role: schema.memberships.role, aiAccessEnabled: schema.tenants.aiAccessEnabled })
      .from(schema.memberships)
      .innerJoin(schema.tenants, eq(schema.tenants.id, schema.memberships.tenantId))
      .where(eq(schema.memberships.userId, userId))
      .orderBy(asc(schema.tenants.name));
    return rows.map((row) => ({ ...row, role: row.role as Role }));
  }

  async countOwnedBy(userId: string): Promise<number> {
    const [row] = await this.db.tx
      .select({ total: count() })
      .from(schema.memberships)
      .where(and(eq(schema.memberships.userId, userId), eq(schema.memberships.role, 'owner')));
    return row?.total ?? 0;
  }

  async list(): Promise<Member[]> {
    const rows = await this.db.tx
      .select({
        id: schema.memberships.id,
        tenantId: schema.memberships.tenantId,
        userId: schema.memberships.userId,
        role: schema.memberships.role,
        createdAt: schema.memberships.createdAt,
        email: schema.users.email,
        name: schema.users.name,
      })
      .from(schema.memberships)
      .innerJoin(schema.users, eq(schema.users.id, schema.memberships.userId))
      .where(isNull(schema.users.deletedAt))
      .orderBy(asc(schema.memberships.createdAt), asc(schema.memberships.id));
    return rows.map((row) => ({ ...row, role: row.role as Role }));
  }

  async lockAndCountOwners(): Promise<number> {
    const rows = await this.db.tx
      .select({ id: schema.memberships.id })
      .from(schema.memberships)
      .where(eq(schema.memberships.role, 'owner'))
      .for('update');
    return rows.length;
  }

  async insert(membership: Membership): Promise<void> {
    try {
      await this.db.tx.insert(schema.memberships).values({ ...membership });
    } catch (error) {
      if (isUniqueViolation(error)) throw new ConflictError('user is already a member of this tenant');
      throw error;
    }
  }

  async updateRole(id: string, role: Role): Promise<void> {
    await this.db.tx.update(schema.memberships).set({ role }).where(eq(schema.memberships.id, id));
  }

  async delete(id: string): Promise<void> {
    await this.db.tx.delete(schema.memberships).where(eq(schema.memberships.id, id));
  }

  async deleteAllForUser(userId: string): Promise<void> {
    await this.db.tx.delete(schema.memberships).where(eq(schema.memberships.userId, userId));
  }
}

@Injectable()
export class DrizzleInvitationRepository implements InvitationRepository {
  constructor(@Inject(TenantDatabase) private readonly db: TenantDatabase) {}

  async insert(invitation: Invitation): Promise<void> {
    await this.db.tx.insert(schema.invitations).values({ ...invitation });
  }

  async revokePendingForEmail(email: string, now: Date): Promise<void> {
    await this.db.tx
      .update(schema.invitations)
      .set({ revokedAt: now })
      .where(
        and(
          eq(schema.invitations.email, email),
          isNull(schema.invitations.acceptedAt),
          isNull(schema.invitations.revokedAt),
        ),
      );
  }

  async listPending(now: Date): Promise<Invitation[]> {
    const rows = await this.db.tx
      .select()
      .from(schema.invitations)
      .where(
        and(
          isNull(schema.invitations.acceptedAt),
          isNull(schema.invitations.revokedAt),
          gt(schema.invitations.expiresAt, now),
        ),
      )
      .orderBy(desc(schema.invitations.createdAt));
    return rows.map(toInvitation);
  }

  async revoke(id: string, now: Date): Promise<boolean> {
    const rows = await this.db.tx
      .update(schema.invitations)
      .set({ revokedAt: now })
      .where(
        and(eq(schema.invitations.id, id), isNull(schema.invitations.acceptedAt), isNull(schema.invitations.revokedAt)),
      )
      .returning({ id: schema.invitations.id });
    return rows.length > 0;
  }

  async findByTokenHash(tokenHash: string): Promise<Invitation | null> {
    const [row] = await this.db.tx.select().from(schema.invitations).where(eq(schema.invitations.tokenHash, tokenHash));
    return row ? toInvitation(row) : null;
  }

  async markAccepted(id: string, now: Date): Promise<boolean> {
    const rows = await this.db.tx
      .update(schema.invitations)
      .set({ acceptedAt: now })
      .where(
        and(
          eq(schema.invitations.id, id),
          isNull(schema.invitations.acceptedAt),
          isNull(schema.invitations.revokedAt),
          gt(schema.invitations.expiresAt, now),
        ),
      )
      .returning({ id: schema.invitations.id });
    return rows.length > 0;
  }
}
