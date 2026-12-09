import { type CanActivate, type ExecutionContext, Inject, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { can, type Permission } from '../../../shared/domain/access';
import { ForbiddenError, TenantSuspendedError, UnauthenticatedError, ValidationError } from '../../../shared/domain/errors';
import { isUuid } from '../../../shared/domain/validation';
import { bindRequestActor, bindRequestIdentity } from '../../../shared/infrastructure/observability/request-context';
import { actorLabelOf } from '../../audit/domain/audit';
import { AuthenticateToken, ResolveTenantAccess } from '../application/account-use-cases';
import { PERMISSION_KEY, ALLOW_SUSPENDED_KEY, type AuthedRequest } from './auth-context';

export function bearerToken(request: AuthedRequest): string {
  const header = request.headers.authorization;
  if (!header?.startsWith('Bearer ')) throw new UnauthenticatedError('Missing bearer token');
  const token = header.slice('Bearer '.length).trim();
  if (!token) throw new UnauthenticatedError('Missing bearer token');
  return token;
}

/** Requires a valid Clerk session; does not require a tenant (e.g. /me, onboarding, accepting invitations). */
@Injectable()
export class AuthenticatedGuard implements CanActivate {
  constructor(@Inject(AuthenticateToken) private readonly authenticate: AuthenticateToken) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthedRequest>();
    request.currentUser = await this.authenticate.execute(bearerToken(request));
    bindRequestIdentity({ userId: request.currentUser.id });
    bindRequestActor({ type: 'user', id: request.currentUser.id, label: actorLabelOf(request.currentUser) });
    return true;
  }
}

/**
 * Authenticates, then resolves the tenant from `x-tenant-id` and checks the caller's membership and role
 * against the database before the route's `@Permission` (default `read`).
 */
@Injectable()
export class TenantAccessGuard implements CanActivate {
  constructor(
    @Inject(AuthenticateToken) private readonly authenticate: AuthenticateToken,
    @Inject(ResolveTenantAccess) private readonly access: ResolveTenantAccess,
    @Inject(Reflector) private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthedRequest>();
    const user = await this.authenticate.execute(bearerToken(request));

    const tenantId = request.header('x-tenant-id');
    if (!isUuid(tenantId)) throw new ValidationError('x-tenant-id header must be a valid tenant id');

    const membership = await this.access.execute(user.id, tenantId);
    const required = this.reflector.getAllAndOverride<Permission | undefined>(PERMISSION_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!can(membership.role, required ?? 'read')) throw new ForbiddenError();
    const allowedWhenSuspended = this.reflector.getAllAndOverride<boolean | undefined>(ALLOW_SUSPENDED_KEY, [context.getHandler(), context.getClass()]);
    if (membership.tenantStatus === 'suspended' && !allowedWhenSuspended) throw new TenantSuspendedError(membership.suspension ?? {});

    request.currentUser = user;
    request.actor = { userId: user.id, tenantId, role: membership.role };
    bindRequestIdentity({ tenantId, userId: user.id });
    bindRequestActor({ type: 'user', id: user.id, label: actorLabelOf(user) });
    return true;
  }
}
