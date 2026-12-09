import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import 'reflect-metadata';
import { MODULE_METADATA } from '@nestjs/common/constants';
import { AppModule } from '../../../app.module';
import { routesOf, type ControllerClass } from '../../../shared/infrastructure/http/route-metadata';
import { AUDIT_ACTIONS, AUDIT_ACTION_VALUES, AUDIT_FIELD_ALLOWLIST } from '../domain/audit';
import { AUDITED_ROUTES, AUDIT_EXEMPT_PREFIXES, AUDIT_EXEMPT_ROUTES } from '../domain/audit-routes';

function controllersOf(module: unknown, seen = new Set<unknown>()): ControllerClass[] {
  if (seen.has(module)) return [];
  seen.add(module);
  const own = (Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, module as object) as ControllerClass[] | undefined) ?? [];
  const imports = (Reflect.getMetadata(MODULE_METADATA.IMPORTS, module as object) as unknown[] | undefined) ?? [];
  return [...own, ...imports.flatMap((child) => controllersOf(child, seen))];
}

/**
 * Provider callbacks and operational endpoints live outside `/v1` (the global prefix excludes them): not part of this rule.
 * `mcp` and `.well-known` are the authenticated MCP endpoint and its OAuth metadata: every write an AI client makes goes through
 * the same use cases as the dashboard (so it is audited there, with actor type `mcp`), and the endpoint itself writes nothing.
 */
const OUTSIDE_V1 = /^\/v1\/(webhooks|internal|health|metrics|mcp|\.well-known)(\/|$)/;

const mutating = controllersOf(AppModule)
  .flatMap((controller) => routesOf(controller, 'v1'))
  .filter((route) => ['POST', 'PUT', 'PATCH', 'DELETE'].includes(route.method) && !OUTSIDE_V1.test(route.path))
  .map((route) => `${route.method} ${route.path}`);

describe('audit drift: every mutating route under /v1 declares its audit trail', () => {
  const exemptByPrefix = (key: string) => Object.keys(AUDIT_EXEMPT_PREFIXES).some((prefix) => key.slice(key.indexOf(' ') + 1).startsWith(prefix));

  it('has an audit action (or a reviewed exemption) for each POST/PUT/PATCH/DELETE route', () => {
    const undeclared = mutating.filter((key) => !(key in AUDITED_ROUTES) && !(key in AUDIT_EXEMPT_ROUTES) && !exemptByPrefix(key));
    assert.deepEqual(undeclared, [], `declare the audit action of these routes in audit-routes.ts (and write it in the use case), or exempt them with a reason: ${undeclared.join(', ')}`);
  });

  it('lists no route that does not exist, and no route twice', () => {
    const known = new Set(mutating);
    const stale = [...Object.keys(AUDITED_ROUTES), ...Object.keys(AUDIT_EXEMPT_ROUTES)].filter((key) => !known.has(key));
    assert.deepEqual(stale, []);
    assert.deepEqual(Object.keys(AUDITED_ROUTES).filter((key) => key in AUDIT_EXEMPT_ROUTES), []);
    assert.ok(Object.values(AUDIT_EXEMPT_ROUTES).every((reason) => reason.length >= 20), 'every exemption says why');
  });

  it('only exempts public storefront routes by prefix (anonymous buyers), never dashboard routes', () => {
    const byPrefix = mutating.filter((key) => !(key in AUDITED_ROUTES) && !(key in AUDIT_EXEMPT_ROUTES) && exemptByPrefix(key));
    assert.ok(byPrefix.length > 0);
    assert.ok(byPrefix.every((key) => key.includes('/v1/public/')), byPrefix.join(', '));
  });

  it('uses action names that are declared, dotted and unique', () => {
    for (const actions of Object.values(AUDITED_ROUTES)) for (const action of actions) assert.ok(AUDIT_ACTION_VALUES.includes(action), action);
    assert.equal(new Set(AUDIT_ACTION_VALUES).size, AUDIT_ACTION_VALUES.length);
    for (const action of AUDIT_ACTION_VALUES) assert.match(action, /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/);
  });

  it('every declared action is really written by some use case (not just declared)', () => {
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const full = path.join(dir, name);
        if (statSync(full).isDirectory()) walk(full);
        else if (full.endsWith('.ts') && !full.endsWith('.test.ts')) files.push(full);
      }
    };
    walk(path.join(process.cwd(), 'src', 'modules'));
    const sources = files.filter((file) => !file.endsWith(path.join('audit', 'domain', 'audit.ts')) && !file.endsWith('audit-routes.ts')).map((file) => readFileSync(file, 'utf8'));
    const unused = Object.keys(AUDIT_ACTIONS).filter((key) => !sources.some((source) => source.includes(`AUDIT_ACTIONS.${key}`)));
    assert.deepEqual(unused, [], 'declared but never recorded');
  });

  it('keeps secrets out of the allowlist of audited fields', () => {
    for (const [entity, fields] of Object.entries(AUDIT_FIELD_ALLOWLIST)) {
      for (const field of fields) assert.ok(!/(secret|token|password|credential|apikey|api_key|ciphertext|authorization|message)/i.test(field), `${entity}.${field}`);
    }
  });

  it('allows a prompt only as the capped agent systemPrompt (long text is dropped, only `truncated` is kept)', () => {
    const prompts = Object.entries(AUDIT_FIELD_ALLOWLIST).flatMap(([entity, fields]) => fields.filter((field) => /prompt/i.test(field)).map((field) => `${entity}.${field}`));
    assert.deepEqual(prompts, ['agent.systemPrompt']);
  });
});
