import 'reflect-metadata';
import { RequestMethod } from '@nestjs/common';
import { GUARDS_METADATA, HTTP_CODE_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import type { Permission } from '../../domain/access';

export type ControllerClass = abstract new (...args: never[]) => unknown;

export interface ControllerRoute {
  /** `GET`, `POST`, ... */
  method: string;
  /** With the prefix, parameters as `{name}`: `/v1/orders/{orderId}`. */
  path: string;
  handler: string;
  /** Names of the guard classes applied to the handler or its controller. */
  guards: string[];
  /** The `@Permission(...)` of the handler, else of the controller, else `read` (what the guard enforces). */
  permission: Permission;
  /** Success status: `@HttpCode(...)` or Nest's default (201 for POST, 200 otherwise). */
  status: number;
}

const PERMISSION_KEY = 'required_permission';

/** Every route a controller class declares, read from the same decorator metadata Nest registers. */
export function routesOf(controller: ControllerClass, prefix: string): ControllerRoute[] {
  const base = (Reflect.getMetadata(PATH_METADATA, controller) as string | undefined) ?? '';
  const classGuards = (Reflect.getMetadata(GUARDS_METADATA, controller) as { name: string }[] | undefined) ?? [];
  const classPermission = Reflect.getMetadata(PERMISSION_KEY, controller) as Permission | undefined;

  return Object.getOwnPropertyNames(controller.prototype)
    .filter((name) => name !== 'constructor')
    .flatMap((name) => {
      const handler = (controller.prototype as Record<string, unknown>)[name] as object;
      const path = Reflect.getMetadata(PATH_METADATA, handler) as string | undefined;
      const method = Reflect.getMetadata(METHOD_METADATA, handler) as RequestMethod | undefined;
      if (path === undefined || method === undefined) return [];
      const handlerGuards = (Reflect.getMetadata(GUARDS_METADATA, handler) as { name: string }[] | undefined) ?? [];
      const permission = (Reflect.getMetadata(PERMISSION_KEY, handler) as Permission | undefined) ?? classPermission ?? 'read';
      const status = (Reflect.getMetadata(HTTP_CODE_METADATA, handler) as number | undefined) ?? (method === RequestMethod.POST ? 201 : 200);
      const segments = [prefix, base, path].map((part) => part.replace(/^\/+|\/+$/g, '')).filter(Boolean);
      return [
        {
          method: RequestMethod[method],
          path: `/${segments.join('/')}`.replace(/:(\w+)/g, '{$1}'),
          handler: name,
          guards: [...classGuards, ...handlerGuards].map((guard) => guard.name),
          permission,
          status,
        },
      ];
    });
}
