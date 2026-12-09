import { SetMetadata, createParamDecorator, type ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';
import type { Actor, Permission as PermissionName } from '../../../shared/domain/access';
import { UnauthenticatedError } from '../../../shared/domain/errors';
import type { User } from '../domain/identity';

export type AuthedRequest = Request & { currentUser?: User; actor?: Actor };

export const PERMISSION_KEY = 'required_permission';
export const ALLOW_SUSPENDED_KEY = 'allow_suspended_tenant';

/** Permission required by a route (defaults to `read` when omitted). */
export const Permission = (permission: PermissionName) => SetMetadata(PERMISSION_KEY, permission);

/** The route keeps working for a suspended tenant (only billing status does: owners must still see why and what to pay). */
export const AllowSuspendedTenant = () => SetMetadata(ALLOW_SUSPENDED_KEY, true);

export const CurrentUser = createParamDecorator((_data: unknown, context: ExecutionContext): User => {
  const { currentUser } = context.switchToHttp().getRequest<AuthedRequest>();
  if (!currentUser) throw new UnauthenticatedError();
  return currentUser;
});

export const CurrentActor = createParamDecorator((_data: unknown, context: ExecutionContext): Actor => {
  const { actor } = context.switchToHttp().getRequest<AuthedRequest>();
  if (!actor) throw new UnauthenticatedError();
  return actor;
});

export const TenantId = createParamDecorator((_data: unknown, context: ExecutionContext): string => {
  const { actor } = context.switchToHttp().getRequest<AuthedRequest>();
  if (!actor) throw new UnauthenticatedError();
  return actor.tenantId;
});
