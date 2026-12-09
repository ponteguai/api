import { randomUUID } from 'node:crypto';
import type { TenantTransactionRunner } from '../../../shared/application/tenant-transaction-runner.port';
import { ForbiddenError, UnauthenticatedError, BusinessRuleError } from '../../../shared/domain/errors';
import { assertUuid } from '../../../shared/domain/validation';
import { scrubString } from '../../../shared/infrastructure/observability/redaction';
import { MAX_OWNED_TENANTS, type ClerkUserData, type User, type UserTenant } from '../domain/identity';
import { newTenant, type Tenant } from '../../tenancy/domain/tenancy';
import { NO_AUDIT, type AuditLogger } from '../../audit/application/audit';
import { AUDIT_ACTIONS } from '../../audit/domain/audit';
import type { TenantRepository } from '../../tenancy/application/ports';
import type {
  ClerkUserDirectory,
  MembershipRepository,
  TokenVerifier,
  UserRepository,
} from './ports';

interface Clock {
  newId: () => string;
  now: () => Date;
}

const defaultClock: Clock = { newId: randomUUID, now: () => new Date() };

/** Verifies a Clerk session token and returns the local user, provisioning it on first sight. */
export class AuthenticateToken {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly verifier: TokenVerifier,
    private readonly users: UserRepository,
    private readonly directory: ClerkUserDirectory,
    private readonly clock: Clock = defaultClock,
  ) {}

  async execute(token: string): Promise<User> {
    const { clerkUserId } = await this.verifier.verify(token);
    return this.forClerkUser(clerkUserId);
  }

  /** The local user behind a Clerk user id that was already verified elsewhere (e.g. an OAuth access token of the MCP server). */
  async forClerkUser(clerkUserId: string): Promise<User> {
    const existing = await this.runner.runAsSystem(() => this.users.findByClerkId(clerkUserId));
    if (existing) {
      if (existing.deletedAt) throw new UnauthenticatedError('Account no longer exists');
      return existing;
    }

    // The Clerk webhook may not have arrived yet: provision from the Clerk API on demand.
    const data = await this.directory.fetch(clerkUserId);
    if (!data) throw new UnauthenticatedError('Unknown user');
    return this.runner.runAsSystem(() => this.users.upsert(data, this.clock.now()));
  }
}

export class UpsertClerkUser {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly users: UserRepository,
    private readonly clock: Clock = defaultClock,
  ) {}

  execute(data: ClerkUserData): Promise<User> {
    return this.runner.runAsSystem(() => this.users.upsert(data, this.clock.now()));
  }
}

/** Unlinks the user from every tenant and erases personal data. Tenants are kept. */
export class DeleteClerkUser {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly users: UserRepository,
    private readonly memberships: MembershipRepository,
    private readonly clock: Clock = defaultClock,
  ) {}

  execute(clerkUserId: string): Promise<void> {
    return this.runner.runAsSystem(async () => {
      const user = await this.users.markDeleted(clerkUserId, this.clock.now());
      if (user) await this.memberships.deleteAllForUser(user.id);
    });
  }
}

export class CreateTenantForUser {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly tenants: TenantRepository,
    private readonly memberships: MembershipRepository,
    private readonly clock: Clock = defaultClock,
    private readonly audit: AuditLogger = NO_AUDIT,
  ) {}

  async execute(userId: string, input: { name: unknown }): Promise<Tenant> {
    const tenant = newTenant({ id: this.clock.newId(), name: input.name }, this.clock.now());

    const owned = await this.runner.runAsUser(userId, () => this.memberships.countOwnedBy(userId));
    if (owned >= MAX_OWNED_TENANTS) {
      throw new BusinessRuleError(`a user can own at most ${MAX_OWNED_TENANTS} tenants`);
    }

    // The new tenant's own id is the scope: RLS only allows writing the current tenant.
    await this.runner.run(tenant.id, async () => {
      await this.tenants.insert(tenant);
      await this.memberships.insert({
        id: this.clock.newId(),
        tenantId: tenant.id,
        userId,
        role: 'owner',
        createdAt: tenant.createdAt,
      });
      await this.audit.record({
        tenantId: tenant.id,
        action: AUDIT_ACTIONS.tenantCreated,
        entityType: 'tenant',
        entityId: tenant.id,
        summary: `Tenant "${tenant.name}" created`,
        changes: { name: tenant.name },
      });
    });
    return tenant;
  }
}

export interface Me {
  user: { id: string; email: string | null; emailVerified: boolean; name: string | null };
  tenants: UserTenant[];
}

export class GetMe {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly memberships: MembershipRepository,
  ) {}

  async execute(user: User): Promise<Me> {
    const tenants = await this.listTenants(user.id);
    return {
      user: { id: user.id, email: user.email, emailVerified: user.emailVerified, name: user.name },
      tenants: tenants.map(({ tenantId, tenantName, role }) => ({ tenantId, tenantName, role })),
    };
  }

  /** The user's CURRENT memberships (read from the database every time), with each company's AI-access opt-in. */
  listTenants(userId: string): Promise<UserTenant[]> {
    return this.runner.runAsUser(userId, () => this.memberships.listForUser(userId));
  }
}

/** Resolves the caller's role in a tenant from the database; never trusts the client. */
export class ResolveTenantAccess {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly memberships: MembershipRepository,
  ) {}

  async execute(userId: string, tenantId: string) {
    assertUuid(tenantId, 'tenantId');
    const found = await this.runner.runAsUser(userId, async () => ({
      membership: await this.memberships.find(tenantId, userId),
      tenant: await this.memberships.tenantSuspension(tenantId),
    }));
    if (!found.membership) throw new ForbiddenError('You are not a member of this tenant');
    const suspended = found.tenant?.status === 'suspended';
    return {
      ...found.membership,
      tenantStatus: suspended ? ('suspended' as const) : ('active' as const),
      aiAccessEnabled: found.tenant?.aiAccessEnabled ?? false,
      // The admin's text is shown to the tenant's members: one clean line, nothing that looks like a secret, capped
      suspension: suspended ? { reason: publicSuspensionReason(found.tenant?.reason), suspendedAt: found.tenant?.suspendedAt ?? null } : null,
    };
  }
}

const SUSPENSION_REASON_MAX = 300;

/** The reason a platform admin wrote, made safe to show to the suspended tenant. */
export function publicSuspensionReason(reason: string | null | undefined): string | null {
  // eslint-disable-next-line no-control-regex -- stripping control characters is the point
  const text = scrubString((reason ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ')).trim();
  return text ? text.slice(0, SUSPENSION_REASON_MAX) : null;
}
