import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import 'reflect-metadata';
import { MODULE_METADATA } from '@nestjs/common/constants';
import { AppModule } from '../../../app.module';
import { NotFoundError } from '../../../shared/domain/errors';
import type { Env } from '../../../shared/infrastructure/config/env';
import { routesOf, type ControllerClass } from '../../../shared/infrastructure/http/route-metadata';
import { renderOpenApiFiles } from '../../../cli/openapi-export';
import { AdminOpenApiController } from './admin-openapi.controller';
import { ADMIN_CONTROLLERS, ADMIN_OPERATIONS, adminRoutes, buildAdminOpenApi } from './admin-openapi';
import { EvolutionWebhookController } from '../../assistant/infrastructure/assistant.controllers';
import { StripeWebhookController } from '../../billing/infrastructure/billing.controllers';
import { PublicStorefrontController } from '../../domains/infrastructure/domains.controllers';
import { PublicThemePreviewController } from '../../design/infrastructure/design.controllers';
import { ClerkWebhookController } from '../../identity/infrastructure/identity.controllers';
import { PagarmeWebhookController } from '../../payments/infrastructure/payments.controllers';
import { CarrierWebhookController } from '../../orders/infrastructure/carrier-webhook.controller';
import { LocalUploadsController } from '../../storage/infrastructure/storage.controllers';
import { McpController } from '../../mcp/infrastructure/mcp.controller';
import { PublicStorefrontApiController } from '../../storefront/infrastructure/storefront.controllers';
import { PublicReviewsController } from '../../reviews/infrastructure/reviews.controllers';
import { PostalCodesController } from '../../postal-codes/infrastructure/postal-codes.controller';
import { HealthController } from '../../../shared/infrastructure/observability/observability.controllers';

type Operation = {
  operationId: string;
  parameters?: { name: string; in: string; $ref?: string }[];
  responses: Record<string, { $ref?: string; headers?: Record<string, unknown> }>;
  security: Record<string, unknown>[];
  requestBody?: unknown;
  'x-required-permission': string;
};
type Spec = { paths: Record<string, Record<string, Operation>>; components: { schemas: Record<string, unknown>; securitySchemes: Record<string, unknown>; responses: Record<string, unknown>; headers: Record<string, unknown> } };
const spec = buildAdminOpenApi(null) as unknown as Spec;

/** Controllers that are deliberately not part of the authenticated dashboard API, and why. */
const NOT_DASHBOARD: Record<string, ControllerClass> = {
  'public storefront API (documented in the public OpenAPI)': PublicStorefrontApiController,
  'public order reviews (documented in the public OpenAPI)': PublicReviewsController,
  'public CEP lookup (public OpenAPI)': PostalCodesController,
  'public host resolution (public OpenAPI)': PublicStorefrontController,
  'public theme preview (public OpenAPI)': PublicThemePreviewController,
  'provider webhook (signature/secret authenticated)': ClerkWebhookController,
  'Stripe webhook': StripeWebhookController,
  'Pagar.me webhook': PagarmeWebhookController,
  'Evolution webhook': EvolutionWebhookController,
  'Carrier webhooks': CarrierWebhookController,
  'health checks': HealthController,
  'development-only upload target': LocalUploadsController,
  'authenticated MCP endpoint and its OAuth metadata (outside /v1, bearer token of an AI client; documented in the README)': McpController,
  'this document': AdminOpenApiController,
};

function controllersOf(module: unknown, seen = new Set<unknown>()): ControllerClass[] {
  if (seen.has(module)) return [];
  seen.add(module);
  const own = (Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, module as object) as ControllerClass[] | undefined) ?? [];
  const imports = (Reflect.getMetadata(MODULE_METADATA.IMPORTS, module as object) as unknown[] | undefined) ?? [];
  return [...own, ...imports.flatMap((child) => controllersOf(child, seen))];
}

describe('dashboard OpenAPI document', () => {
  const implemented = adminRoutes();
  const documented = Object.entries(spec.paths).flatMap(([route, operations]) => Object.keys(operations).map((method) => `${method.toUpperCase()} ${route}`));

  it('documents every route of the dashboard controllers, and nothing that does not exist', () => {
    assert.deepEqual([...documented].sort(), implemented.map((route) => route.key).sort());
    assert.deepEqual(Object.keys(ADMIN_OPERATIONS).sort(), implemented.map((route) => route.key).sort());
  });

  it('knows every controller of the application: each is either documented here or on the exclusion list', () => {
    const known = new Set<ControllerClass>([...ADMIN_CONTROLLERS, ...Object.values(NOT_DASHBOARD)]);
    const unknown = controllersOf(AppModule).filter((controller) => !known.has(controller)).map((controller) => controller.name);
    assert.deepEqual(unknown, [], `new controller(s) not listed in ADMIN_CONTROLLERS or NOT_DASHBOARD: ${unknown.join(', ')}`);
    for (const controller of ADMIN_CONTROLLERS) assert.ok(controllersOf(AppModule).includes(controller), `${controller.name} is not part of the application`);
  });

  it('only includes authenticated routes, and says which kind of authentication each needs', () => {
    for (const route of implemented) {
      assert.ok(['TenantAccessGuard', 'AuthenticatedGuard', 'PlatformAdminGuard'].some((guard) => route.guards.includes(guard)), `${route.key} has no authentication guard`);
      const operation = spec.paths[route.path]![route.method.toLowerCase()]!;
      assert.deepEqual(operation.security, route.guards.includes('TenantAccessGuard') ? [{ clerkBearer: [], tenantHeader: [] }] : [{ clerkBearer: [] }], route.key);
    }
  });

  it('states the permission each route needs, read from the same decorators the guard reads', () => {
    const permissionOf = (key: string) => spec.paths[key.slice(key.indexOf(' ') + 1)]![key.slice(0, key.indexOf(' ')).toLowerCase()]!['x-required-permission'];
    assert.equal(permissionOf('GET /v1/products'), 'read');
    assert.equal(permissionOf('POST /v1/products'), 'catalog:write');
    assert.equal(permissionOf('PATCH /v1/orders/{orderId}/shipments/{shipmentId}'), 'shipments:write');
    assert.equal(permissionOf('PATCH /v1/stores/{storeId}'), 'stores:manage');
    assert.equal(permissionOf('POST /v1/stores/{storeId}/uploads'), 'catalog:write');
    assert.equal(permissionOf('PUT /v1/stores/{storeId}/payment-credentials/{provider}'), 'payments:manage', 'class-level @Permission');
    assert.equal(permissionOf('GET /v1/billing'), 'billing:manage');
    assert.equal(permissionOf('POST /v1/orders/{orderId}/refunds'), 'orders:refund');
    assert.equal(permissionOf('GET /v1/orders/{orderId}/refunds'), 'read');
    assert.equal(permissionOf('GET /v1/audit-logs'), 'audit:read');
    assert.equal(permissionOf('GET /v1/audit-logs/export'), 'audit:read');
    assert.equal(permissionOf('GET /v1/tenants/{tenantId}/ai-access'), 'ai_access:manage', 'class-level @Permission, owner only');
    assert.equal(permissionOf('PATCH /v1/tenants/{tenantId}/ai-access'), 'ai_access:manage');
    for (const route of implemented) {
      const expected = route.guards.includes('PlatformAdminGuard') ? 'platform_admin' : route.permission;
      assert.equal(spec.paths[route.path]![route.method.toLowerCase()]!['x-required-permission'], expected);
    }
  });

  it('documents the platform admin API strictly: tag Admin, platform_admin, no tenant header, every route behind both guards', () => {
    const admin = implemented.filter((route) => route.path.startsWith('/v1/admin/'));
    assert.deepEqual(admin.map((route) => route.key).sort(), [
      'GET /v1/admin/ai-jobs',
      'GET /v1/admin/ai-usage',
      'GET /v1/admin/announcements',
      'GET /v1/admin/announcements/{announcementId}',
      'GET /v1/admin/audit-logs',
      'GET /v1/admin/billing/fee-periods',
      'GET /v1/admin/billing/plans',
      'GET /v1/admin/billing/plans/{planId}',
      'GET /v1/admin/channels',
      'GET /v1/admin/domains',
      'GET /v1/admin/health',
      'GET /v1/admin/overview',
      'GET /v1/admin/refunds',
      'GET /v1/admin/search',
      'GET /v1/admin/tenants',
      'GET /v1/admin/tenants/{tenantId}',
      'GET /v1/admin/tenants/{tenantId}/deletion',
      'GET /v1/admin/tenants/{tenantId}/plan-grant',
      'PATCH /v1/admin/announcements/{announcementId}',
      'PATCH /v1/admin/billing/plans/{planId}',
      'POST /v1/admin/ai-jobs/{jobId}/retry',
      'POST /v1/admin/announcements',
      'POST /v1/admin/announcements/{announcementId}/preview',
      'POST /v1/admin/announcements/{announcementId}/send',
      'POST /v1/admin/announcements/{announcementId}/test',
      'POST /v1/admin/billing/plans',
      'POST /v1/admin/billing/plans/{planId}/archive',
      'POST /v1/admin/billing/plans/{planId}/price',
      'POST /v1/admin/billing/plans/{planId}/unarchive',
      'POST /v1/admin/health/check/{integration}',
      'POST /v1/admin/refunds/{refundId}/resolve',
      'POST /v1/admin/tenants/{tenantId}/delete',
      'POST /v1/admin/tenants/{tenantId}/plan-grant',
      'POST /v1/admin/tenants/{tenantId}/plan-grant/revoke',
      'POST /v1/admin/tenants/{tenantId}/suspend',
      'POST /v1/admin/tenants/{tenantId}/unsuspend',
    ]);
    for (const route of admin) {
      const operation = spec.paths[route.path]![route.method.toLowerCase()]! as unknown as { tags: string[]; security: unknown; 'x-required-permission': string };
      assert.deepEqual(route.guards, ['RateLimitGuard', 'PlatformAdminGuard'], route.key);
      assert.deepEqual(operation.tags, ['Admin'], route.key);
      assert.equal(operation['x-required-permission'], 'platform_admin', route.key);
      assert.deepEqual(operation.security, [{ clerkBearer: [] }], `${route.key} takes no x-tenant-id`);
    }
    assert.ok(implemented.filter((route) => !route.path.startsWith('/v1/admin/')).every((route) => !route.guards.includes('PlatformAdminGuard')), 'only /v1/admin routes use the admin guard');
  });

  it('documents the status codes the controllers really return', () => {
    for (const route of implemented) {
      const expected = ADMIN_OPERATIONS[route.key]!.status ?? 200;
      assert.equal(route.status, expected, `${route.key} answers ${route.status}`);
      assert.ok(String(route.status) in spec.paths[route.path]![route.method.toLowerCase()]!.responses, route.key);
    }
  });

  it('declares X-Total-Count on every paginated list, and only there', () => {
    const paginated = Object.entries(ADMIN_OPERATIONS).filter(([, doc]) => doc.paginated).map(([key]) => key).sort();
    assert.deepEqual(paginated, [
      'GET /v1/admin/ai-jobs',
      'GET /v1/admin/ai-usage',
      'GET /v1/admin/announcements',
      'GET /v1/admin/audit-logs',
      'GET /v1/admin/billing/fee-periods',
      'GET /v1/admin/billing/plans',
      'GET /v1/admin/channels',
      'GET /v1/admin/domains',
      'GET /v1/admin/refunds',
      'GET /v1/admin/tenants',
      'GET /v1/audit-logs',
      'GET /v1/conversations',
      'GET /v1/customers',
      'GET /v1/order-requests',
      'GET /v1/orders',
      'GET /v1/products',
      'GET /v1/reviews',
    ]);
    for (const key of Object.keys(ADMIN_OPERATIONS)) {
      const route = implemented.find((candidate) => candidate.key === key)!;
      const ok = spec.paths[route.path]![route.method.toLowerCase()]!.responses[String(route.status)]!;
      assert.equal(Boolean(ok.headers && 'X-Total-Count' in ok.headers), paginated.includes(key), key);
    }
  });

  it('declares every path parameter, every request body, and resolves every $ref', () => {
    for (const route of implemented) {
      const operation = spec.paths[route.path]![route.method.toLowerCase()]!;
      for (const [, name] of route.path.matchAll(/\{(\w+)\}/g)) {
        assert.ok(operation.parameters?.some((parameter) => parameter.in === 'path' && parameter.name === name), `${route.key} must declare {${name}}`);
      }
      assert.equal(Boolean(operation.requestBody), Boolean(ADMIN_OPERATIONS[route.key]!.body), `${route.key} request body`);
    }
    const serialized = JSON.stringify(spec);
    for (const [, group, name] of serialized.matchAll(/"\$ref":"#\/components\/(schemas|responses|headers)\/(\w+)"/g)) {
      assert.ok(name! in (spec.components as Record<string, Record<string, unknown>>)[group!]!, `missing ${group}/${name}`);
    }
    assert.deepEqual(Object.keys(spec.components.securitySchemes).sort(), ['clerkBearer', 'tenantHeader']);
  });

  it('has unique operation ids', () => {
    const ids = Object.values(spec.paths).flatMap((operations) => Object.values(operations).map((operation) => operation.operationId));
    assert.equal(new Set(ids).size, ids.length);
  });

  it('describes the request schemas the controllers actually validate', () => {
    const body = (key: string) => {
      const [method, route] = key.split(' ') as [string, string];
      return (spec.paths[route]![method.toLowerCase()]!.requestBody as { content: { 'application/json': { schema: { properties: Record<string, unknown>; additionalProperties?: boolean; required?: string[] } } } }).content['application/json'].schema;
    };
    const upload = body('POST /v1/stores/{storeId}/uploads');
    assert.deepEqual(Object.keys(upload.properties).sort(), ['contentType', 'purpose', 'sizeBytes']);
    assert.equal(upload.additionalProperties, false);
    assert.ok(Object.keys(body('PATCH /v1/stores/{storeId}').properties).includes('notifyBuyersOnShipment'));
    const query = spec.paths['/v1/products']!.get!.parameters as unknown as { name: string; required: boolean }[];
    assert.deepEqual(query.map((parameter) => parameter.name).sort(), ['active', 'brand', 'limit', 'offset', 'q', 'tag']);
    assert.ok(query.every((parameter) => parameter.required === false));
    assert.ok(!JSON.stringify(spec).includes('9007199254740991'), 'no safe-integer noise');
  });

  it('is deterministic and does not depend on the deployment', () => {
    assert.equal(JSON.stringify(buildAdminOpenApi(null)), JSON.stringify(buildAdminOpenApi(null)));
    assert.deepEqual((buildAdminOpenApi('https://api.example.com') as { servers: unknown }).servers, [{ url: 'https://api.example.com' }]);
    assert.equal('servers' in spec, false);
  });

  it('routesOf reads paths, guards and defaults from decorators', () => {
    const routes = routesOf(AdminOpenApiController, 'v1');
    assert.deepEqual(routes.map((route) => [route.method, route.path, route.status]), [['GET', '/v1/openapi.json', 200]]);
  });

  it('matches the committed openapi/*.json files (run `pnpm openapi:export` after changing routes or documentation)', () => {
    for (const [name, content] of Object.entries(renderOpenApiFiles())) {
      const committed = readFileSync(path.join(process.cwd(), 'openapi', name), 'utf8').replace(/\r\n/g, '\n');
      assert.equal(committed, content, `openapi/${name} is out of date`);
    }
  });
});

describe('GET /v1/openapi.json', () => {
  const controller = (env: Partial<Env>) => new AdminOpenApiController(env as Env);

  it('is on outside production and off in production unless ENABLE_ADMIN_OPENAPI=true', () => {
    assert.ok((controller({ NODE_ENV: 'development' }).get() as { openapi: string }).openapi.startsWith('3.1'));
    assert.throws(() => controller({ NODE_ENV: 'production' }).get(), NotFoundError);
    assert.ok(controller({ NODE_ENV: 'production', ENABLE_ADMIN_OPENAPI: 'true' }).get());
    assert.throws(() => controller({ NODE_ENV: 'development', ENABLE_ADMIN_OPENAPI: 'false' }).get(), NotFoundError);
  });

  it('puts the configured public API URL in the servers list', () => {
    const document = controller({ NODE_ENV: 'development', PUBLIC_API_URL: 'https://api.example.com' }).get() as { servers: unknown };
    assert.deepEqual(document.servers, [{ url: 'https://api.example.com' }]);
  });
});
