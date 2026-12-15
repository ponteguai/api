import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import 'reflect-metadata';
import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { API_PREFIX } from '../../../shared/infrastructure/http/api-version';
import { PublicStorefrontController } from '../../domains/infrastructure/domains.controllers';
import { PublicThemePreviewController } from '../../design/infrastructure/design.controllers';
import { PostalCodesController } from '../../postal-codes/infrastructure/postal-codes.controller';
import { buildPublicOpenApi } from './public-openapi';
import { PublicStorefrontApiController } from './storefront.controllers';
import { PublicReviewsController } from '../../reviews/infrastructure/reviews.controllers';

type Spec = {
  paths: Record<string, Record<string, { parameters?: { name: string; in: string; $ref?: string }[] }>>;
  components: { schemas: Record<string, unknown>; parameters: Record<string, { name: string }> };
};
const spec = buildPublicOpenApi(null) as unknown as Spec;

/** Every route a controller class declares, as "METHOD /path/{param}". */
function routesOf(controller: abstract new (...args: never[]) => unknown): string[] {
  const base = Reflect.getMetadata(PATH_METADATA, controller) as string;
  return Object.getOwnPropertyNames(controller.prototype)
    .filter((name) => name !== 'constructor')
    .flatMap((name) => {
      const handler = (controller.prototype as Record<string, unknown>)[name] as object;
      const path = Reflect.getMetadata(PATH_METADATA, handler) as string | undefined;
      const method = Reflect.getMetadata(METHOD_METADATA, handler) as RequestMethod | undefined;
      if (path === undefined || method === undefined) return [];
      return [`${RequestMethod[method]} /${API_PREFIX}/${base}/${path}`.replace(/:(\w+)/g, '{$1}')];
    });
}

describe('public OpenAPI document', () => {
  const documented = Object.entries(spec.paths).flatMap(([path, operations]) => Object.keys(operations).map((method) => `${method.toUpperCase()} ${path}`));

  it('documents every public route, and nothing that does not exist', () => {
    const implemented = [
      ...routesOf(PublicStorefrontApiController),
      ...routesOf(PublicReviewsController),
      ...routesOf(PublicStorefrontController),
      ...routesOf(PublicThemePreviewController),
      ...routesOf(PostalCodesController),
    ].filter((route) => !route.endsWith('/openapi.json'));
    assert.deepEqual([...documented].sort(), [...implemented].sort());
  });

  it('declares every path parameter and resolves every $ref', () => {
    const serialized = JSON.stringify(spec);
    for (const [, name] of [...serialized.matchAll(/"\$ref":"#\/components\/schemas\/(\w+)"/g)]) {
      assert.ok(name! in spec.components.schemas, `missing schema ${name}`);
    }
    for (const [, name] of [...serialized.matchAll(/"\$ref":"#\/components\/parameters\/(\w+)"/g)]) {
      assert.ok(name! in spec.components.parameters, `missing parameter ${name}`);
    }
    for (const [path, operations] of Object.entries(spec.paths)) {
      const expected = [...path.matchAll(/\{(\w+)\}/g)].map((match) => match[1]!);
      for (const [method, operation] of Object.entries(operations)) {
        const declared = (operation.parameters ?? []).map((parameter) => (parameter.$ref ? spec.components.parameters[parameter.$ref.split('/').pop()!]!.name : parameter.name));
        for (const name of expected) assert.ok(declared.includes(name), `${method} ${path} must declare {${name}}`);
      }
    }
  });

  it('adds the server URL only when one is configured', () => {
    assert.equal('servers' in spec, false);
    assert.deepEqual((buildPublicOpenApi('https://api.example.com') as { servers: unknown }).servers, [{ url: 'https://api.example.com' }]);
  });
});
