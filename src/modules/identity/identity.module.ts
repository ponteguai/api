import { Logger, Module } from '@nestjs/common';
import { EMAIL_SENDER, type EmailSender } from '../../shared/application/email-sender.port';
import { ENTITLEMENT_CHECKER, type EntitlementChecker } from '../../shared/application/entitlements.port';
import { STAFF_ALERTS } from '../../shared/application/staff-alerts.port';
import {
  TENANT_TRANSACTION_RUNNER,
  type TenantTransactionRunner,
} from '../../shared/application/tenant-transaction-runner.port';
import { ENV, type Env } from '../../shared/infrastructure/config/env';
import { AUDIT_LOGGER, type AuditLogger } from '../audit/application/audit';
import { TENANT_REPOSITORY, type TenantRepository } from '../tenancy/application/ports';
import { DrizzleTenantRepository } from '../tenancy/infrastructure/drizzle-repositories';
import {
  AuthenticateToken,
  CreateTenantForUser,
  DeleteClerkUser,
  GetMe,
  ResolveTenantAccess,
  UpsertClerkUser,
} from './application/account-use-cases';
import {
  CLERK_USER_DIRECTORY,
  INVITATION_REPOSITORY,
  MEMBERSHIP_REPOSITORY,
  PLATFORM_ADMIN_CHECKER,
  TEAM_NOTIFIER,
  TOKEN_VERIFIER,
  USER_REPOSITORY,
  type ClerkUserDirectory,
  type InvitationRepository,
  type MembershipRepository,
  type PlatformAdminChecker,
  type TeamNotifier,
  type TokenVerifier,
  type UserRepository,
} from './application/ports';
import {
  AcceptInvitation,
  ChangeMemberRole,
  InviteMember,
  ListInvitations,
  ListMembers,
  RemoveMember,
  RevokeInvitation,
} from './application/team-use-cases';
import { AuthenticatedGuard, TenantAccessGuard } from './infrastructure/auth.guards';
import { ClerkApiUserDirectory, ClerkPlatformAdminChecker, ClerkTokenVerifier, ClerkWebhookVerifier } from './infrastructure/clerk-adapters';
import {
  DrizzleInvitationRepository,
  DrizzleMembershipRepository,
  DrizzleUserRepository,
} from './infrastructure/drizzle-identity.repositories';
import {
  AccountController,
  CLERK_WEBHOOK_VERIFIER,
  ClerkWebhookController,
  TeamController,
} from './infrastructure/identity.controllers';
import { EmailStaffAlerts, EmailTeamNotifier } from './infrastructure/email-notifiers';

type Runner = TenantTransactionRunner;
const logger = new Logger('Notifications');
const adminLogger = new Logger('PlatformAdmin');
const log = (message: string) => logger.warn(message);

@Module({
  controllers: [AccountController, TeamController, ClerkWebhookController],
  providers: [
    AuthenticatedGuard,
    TenantAccessGuard,
    { provide: TENANT_REPOSITORY, useClass: DrizzleTenantRepository },
    { provide: USER_REPOSITORY, useClass: DrizzleUserRepository },
    { provide: MEMBERSHIP_REPOSITORY, useClass: DrizzleMembershipRepository },
    { provide: INVITATION_REPOSITORY, useClass: DrizzleInvitationRepository },
    {
      provide: TOKEN_VERIFIER,
      inject: [ENV],
      useFactory: (env: Env) =>
        new ClerkTokenVerifier({
          secretKey: env.CLERK_SECRET_KEY,
          jwtKey: env.CLERK_JWT_KEY,
          authorizedParties: env.CLERK_AUTHORIZED_PARTIES.length ? env.CLERK_AUTHORIZED_PARTIES : undefined,
        }),
    },
    { provide: CLERK_USER_DIRECTORY, inject: [ENV], useFactory: (env: Env) => new ClerkApiUserDirectory(env.CLERK_SECRET_KEY, env.CLERK_API_URL) },
    {
      provide: PLATFORM_ADMIN_CHECKER,
      inject: [ENV],
      useFactory: (env: Env): PlatformAdminChecker => new ClerkPlatformAdminChecker({ secretKey: env.CLERK_SECRET_KEY, apiUrl: env.CLERK_API_URL, warn: (message) => adminLogger.warn(message) }),
    },
    {
      provide: CLERK_WEBHOOK_VERIFIER,
      inject: [ENV],
      useFactory: (env: Env) => (env.CLERK_WEBHOOK_SECRET ? new ClerkWebhookVerifier(env.CLERK_WEBHOOK_SECRET) : null),
    },
    {
      provide: AuthenticateToken,
      inject: [TENANT_TRANSACTION_RUNNER, TOKEN_VERIFIER, USER_REPOSITORY, CLERK_USER_DIRECTORY],
      useFactory: (runner: Runner, verifier: TokenVerifier, users: UserRepository, directory: ClerkUserDirectory) =>
        new AuthenticateToken(runner, verifier, users, directory),
    },
    {
      provide: UpsertClerkUser,
      inject: [TENANT_TRANSACTION_RUNNER, USER_REPOSITORY],
      useFactory: (runner: Runner, users: UserRepository) => new UpsertClerkUser(runner, users),
    },
    {
      provide: DeleteClerkUser,
      inject: [TENANT_TRANSACTION_RUNNER, USER_REPOSITORY, MEMBERSHIP_REPOSITORY],
      useFactory: (runner: Runner, users: UserRepository, memberships: MembershipRepository) =>
        new DeleteClerkUser(runner, users, memberships),
    },
    {
      provide: CreateTenantForUser,
      inject: [TENANT_TRANSACTION_RUNNER, TENANT_REPOSITORY, MEMBERSHIP_REPOSITORY, AUDIT_LOGGER],
      useFactory: (runner: Runner, tenants: TenantRepository, memberships: MembershipRepository, audit: AuditLogger) =>
        new CreateTenantForUser(runner, tenants, memberships, undefined, audit),
    },
    {
      provide: GetMe,
      inject: [TENANT_TRANSACTION_RUNNER, MEMBERSHIP_REPOSITORY],
      useFactory: (runner: Runner, memberships: MembershipRepository) => new GetMe(runner, memberships),
    },
    {
      provide: ResolveTenantAccess,
      inject: [TENANT_TRANSACTION_RUNNER, MEMBERSHIP_REPOSITORY],
      useFactory: (runner: Runner, memberships: MembershipRepository) => new ResolveTenantAccess(runner, memberships),
    },
    {
      provide: ListMembers,
      inject: [TENANT_TRANSACTION_RUNNER, MEMBERSHIP_REPOSITORY],
      useFactory: (runner: Runner, memberships: MembershipRepository) => new ListMembers(runner, memberships),
    },
    {
      provide: ChangeMemberRole,
      inject: [TENANT_TRANSACTION_RUNNER, MEMBERSHIP_REPOSITORY, AUDIT_LOGGER],
      useFactory: (runner: Runner, memberships: MembershipRepository, audit: AuditLogger) => new ChangeMemberRole(runner, memberships, audit),
    },
    {
      provide: RemoveMember,
      inject: [TENANT_TRANSACTION_RUNNER, MEMBERSHIP_REPOSITORY, AUDIT_LOGGER],
      useFactory: (runner: Runner, memberships: MembershipRepository, audit: AuditLogger) => new RemoveMember(runner, memberships, audit),
    },
    {
      provide: TEAM_NOTIFIER,
      inject: [TENANT_TRANSACTION_RUNNER, TENANT_REPOSITORY, MEMBERSHIP_REPOSITORY, EMAIL_SENDER, ENV],
      useFactory: (runner: Runner, tenants: TenantRepository, memberships: MembershipRepository, sender: EmailSender, env: Env) =>
        new EmailTeamNotifier(runner, tenants, memberships, sender, env.APP_URL ?? null, log),
    },
    {
      provide: STAFF_ALERTS,
      inject: [TENANT_TRANSACTION_RUNNER, MEMBERSHIP_REPOSITORY, EMAIL_SENDER, ENV],
      useFactory: (runner: Runner, memberships: MembershipRepository, sender: EmailSender, env: Env) =>
        new EmailStaffAlerts(runner, memberships, sender, env.APP_URL ?? null, log),
    },
    {
      provide: InviteMember,
      inject: [TENANT_TRANSACTION_RUNNER, MEMBERSHIP_REPOSITORY, INVITATION_REPOSITORY, TEAM_NOTIFIER, ENTITLEMENT_CHECKER, AUDIT_LOGGER],
      useFactory: (
        runner: Runner,
        memberships: MembershipRepository,
        invitations: InvitationRepository,
        notifier: TeamNotifier,
        entitlements: EntitlementChecker,
        audit: AuditLogger,
      ) => new InviteMember(runner, memberships, invitations, undefined, notifier, entitlements, audit),
    },
    {
      provide: ListInvitations,
      inject: [TENANT_TRANSACTION_RUNNER, INVITATION_REPOSITORY],
      useFactory: (runner: Runner, invitations: InvitationRepository) => new ListInvitations(runner, invitations),
    },
    {
      provide: RevokeInvitation,
      inject: [TENANT_TRANSACTION_RUNNER, INVITATION_REPOSITORY, AUDIT_LOGGER],
      useFactory: (runner: Runner, invitations: InvitationRepository, audit: AuditLogger) => new RevokeInvitation(runner, invitations, undefined, audit),
    },
    {
      provide: AcceptInvitation,
      inject: [TENANT_TRANSACTION_RUNNER, MEMBERSHIP_REPOSITORY, INVITATION_REPOSITORY, AUDIT_LOGGER],
      useFactory: (runner: Runner, memberships: MembershipRepository, invitations: InvitationRepository, audit: AuditLogger) =>
        new AcceptInvitation(runner, memberships, invitations, undefined, audit),
    },
  ],
  exports: [AuthenticateToken, ResolveTenantAccess, GetMe, STAFF_ALERTS, PLATFORM_ADMIN_CHECKER],
})
export class IdentityModule {}
