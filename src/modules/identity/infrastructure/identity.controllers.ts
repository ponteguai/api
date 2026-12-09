import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Req,
  ServiceUnavailableException,
  UseGuards,
  type RawBodyRequest,
} from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import type { Actor } from '../../../shared/domain/access';
import type { User } from '../domain/identity';
import { parseInput } from '../../../shared/infrastructure/http/parse-input';
import {
  CreateTenantForUser,
  DeleteClerkUser,
  GetMe,
  UpsertClerkUser,
} from '../application/account-use-cases';
import {
  AcceptInvitation,
  ChangeMemberRole,
  InviteMember,
  ListInvitations,
  ListMembers,
  RemoveMember,
  RevokeInvitation,
} from '../application/team-use-cases';
import { CurrentActor, CurrentUser, Permission } from './auth-context';
import { AuthenticatedGuard, TenantAccessGuard } from './auth.guards';
import { fromClerkWebhookUser } from './clerk-user-mapper';
import type { ClerkWebhookVerifier } from './clerk-adapters';

export const CLERK_WEBHOOK_VERIFIER = Symbol('ClerkWebhookVerifier');

export const nameBody = z.object({ name: z.string() }).strict();
export const acceptBody = z.object({ token: z.string() }).strict();
export const roleBody = z.object({ role: z.string() }).strict();
export const inviteBody = z.object({ email: z.string(), role: z.string() }).strict();

@Controller()
export class AccountController {
  constructor(
    @Inject(GetMe) private readonly getMe: GetMe,
    @Inject(CreateTenantForUser) private readonly createTenant: CreateTenantForUser,
    @Inject(AcceptInvitation) private readonly acceptInvitation: AcceptInvitation,
  ) {}

  @Get('me')
  @UseGuards(AuthenticatedGuard)
  me(@CurrentUser() user: User) {
    return this.getMe.execute(user);
  }

  @Post('onboarding/tenants')
  @UseGuards(AuthenticatedGuard)
  tenant(@CurrentUser() user: User, @Body() body: unknown) {
    return this.createTenant.execute(user.id, parseInput(nameBody, body));
  }

  @Post('invitations/accept')
  @HttpCode(200)
  @UseGuards(AuthenticatedGuard)
  accept(@CurrentUser() user: User, @Body() body: unknown) {
    return this.acceptInvitation.execute(user, parseInput(acceptBody, body).token);
  }
}

@Controller('team')
@UseGuards(TenantAccessGuard)
export class TeamController {
  constructor(
    @Inject(ListMembers) private readonly listMembers: ListMembers,
    @Inject(ChangeMemberRole) private readonly changeRole: ChangeMemberRole,
    @Inject(RemoveMember) private readonly removeMember: RemoveMember,
    @Inject(InviteMember) private readonly inviteMember: InviteMember,
    @Inject(ListInvitations) private readonly listInvitations: ListInvitations,
    @Inject(RevokeInvitation) private readonly revokeInvitation: RevokeInvitation,
  ) {}

  @Get('members')
  members(@CurrentActor() actor: Actor) {
    return this.listMembers.execute(actor);
  }

  @Patch('members/:membershipId')
  @Permission('team:manage')
  role(@CurrentActor() actor: Actor, @Param('membershipId') membershipId: string, @Body() body: unknown) {
    return this.changeRole.execute(actor, membershipId, parseInput(roleBody, body).role);
  }

  // Any member can leave; removing someone else is checked in the use case
  @Delete('members/:membershipId')
  @HttpCode(204)
  async remove(@CurrentActor() actor: Actor, @Param('membershipId') membershipId: string) {
    await this.removeMember.execute(actor, membershipId);
  }

  @Get('invitations')
  @Permission('team:manage')
  invitations(@CurrentActor() actor: Actor) {
    return this.listInvitations.execute(actor);
  }

  @Post('invitations')
  @Permission('team:manage')
  invite(@CurrentActor() actor: Actor, @Body() body: unknown) {
    return this.inviteMember.execute(actor, parseInput(inviteBody, body));
  }

  @Delete('invitations/:invitationId')
  @HttpCode(204)
  @Permission('team:manage')
  async revoke(@CurrentActor() actor: Actor, @Param('invitationId') invitationId: string) {
    await this.revokeInvitation.execute(actor, invitationId);
  }
}

@Controller('webhooks/clerk')
export class ClerkWebhookController {
  constructor(
    @Inject(CLERK_WEBHOOK_VERIFIER) private readonly verifier: ClerkWebhookVerifier | null,
    @Inject(UpsertClerkUser) private readonly upsertUser: UpsertClerkUser,
    @Inject(DeleteClerkUser) private readonly deleteUser: DeleteClerkUser,
  ) {}

  @Post()
  @HttpCode(200)
  async receive(@Req() request: RawBodyRequest<Request>) {
    if (!this.verifier) throw new ServiceUnavailableException('Clerk webhook is not configured');
    if (!request.rawBody) throw new BadRequestException('Missing request body');

    const event = this.verifier.verify(request.rawBody, {
      id: request.header('svix-id'),
      timestamp: request.header('svix-timestamp'),
      signature: request.header('svix-signature'),
    });

    switch (event.type) {
      case 'user.created':
      case 'user.updated':
        await this.upsertUser.execute(fromClerkWebhookUser(event.data));
        break;
      case 'user.deleted': {
        const { id } = parseInput(z.object({ id: z.string().min(1) }), event.data);
        await this.deleteUser.execute(id);
        break;
      }
      default:
        break; // other events are acknowledged and ignored
    }
    return { received: true };
  }
}
