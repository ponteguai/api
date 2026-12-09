import { type CanActivate, type ExecutionContext, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { ValidationError } from '../../../shared/domain/errors';
import { bindRequestActor, bindRequestIdentity } from '../../../shared/infrastructure/observability/request-context';
import { actorLabelOf } from '../../audit/domain/audit';
import { AuthenticateToken } from '../../identity/application/account-use-cases';
import { PLATFORM_ADMIN_CHECKER, type PlatformAdminChecker } from '../../identity/application/ports';
import type { AuthedRequest } from '../../identity/infrastructure/auth-context';
import { bearerToken } from '../../identity/infrastructure/auth.guards';

/**
 * Lets the platform's own staff in: a valid Clerk session whose Clerk user has `publicMetadata.role === "admin"`
 * (checked through the Backend API by the `PlatformAdminChecker`; never from the token, a header or `unsafeMetadata`).
 * - No or invalid session: 401, like every other route.
 * - A signed-in user who is not an admin: 404, so the admin API's existence is not revealed to them.
 * - Clerk cannot be asked (error, 429, timeout): 503 `service_unavailable` and nobody gets in (fails closed).
 * - `x-tenant-id` must be absent: admins never act inside a tenant (there is no impersonation by design). It is checked
 *   after the role, so it tells non-admins nothing.
 * Every call is bound to the admin as the audit actor (`platform_admin`).
 */
@Injectable()
export class PlatformAdminGuard implements CanActivate {
  constructor(
    @Inject(PLATFORM_ADMIN_CHECKER) private readonly admins: PlatformAdminChecker,
    @Inject(AuthenticateToken) private readonly authenticate: AuthenticateToken,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthedRequest>();
    const user = await this.authenticate.execute(bearerToken(request));
    if (!(await this.admins.isPlatformAdmin(user.clerkUserId))) throw new NotFoundException();
    if (request.header('x-tenant-id') !== undefined) throw new ValidationError('the admin API does not use x-tenant-id');
    request.currentUser = user;
    bindRequestIdentity({ userId: user.id });
    bindRequestActor({ type: 'platform_admin', id: user.clerkUserId, label: actorLabelOf(user) });
    return true;
  }
}
