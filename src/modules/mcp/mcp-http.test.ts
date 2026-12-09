import assert from 'node:assert/strict';
import { request as httpRequest, type Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import { z } from 'zod';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { UnauthenticatedError } from '../../shared/domain/errors';
import { InMemoryRateLimitStore } from '../../shared/infrastructure/http/in-memory-rate-limit-store';
import { RateLimiter } from '../../shared/infrastructure/http/rate-limit';
import { requestContext } from '../../shared/infrastructure/observability/request-context';
import type { User } from '../identity/domain/identity';
import { defineTool } from './application/tool';
import { McpToolService } from './application/tool-service';
import type { ResolveMcpTenant } from './application/tenant-resolution';
import { clerkFrontendApiUrl, hostMatches, MCP_METADATA_PATH, parseMcpResourceUrl } from './domain/resource';
import { ClerkMcpTokenVerifier, type ClerkOAuthClient } from './infrastructure/clerk-mcp-token-verifier';
import { McpHttpGateway, type McpHttpConfig } from './infrastructure/mcp-http';
import { FakeMcpTokenVerifier } from './testing/fake-token-verifier';

const RESOURCE = 'https://api.example.com/mcp';

describe('ClerkMcpTokenVerifier (against Clerk-shaped answers)', () => {
  type Answer = Awaited<ReturnType<ClerkOAuthClient['authenticateRequest']>> | Error;
  function verifierFor(answer: Answer) {
    const calls: { authorization: string | null; audience: unknown }[] = [];
    const client: ClerkOAuthClient = {
      authenticateRequest: async (request, options) => {
        calls.push({ authorization: request.headers.get('authorization'), audience: options.audience });
        if (answer instanceof Error) throw answer;
        return answer;
      },
    };
    return { verifier: new ClerkMcpTokenVerifier({ client, resourceUrl: RESOURCE }), calls };
  }
  const signedIn = (auth: unknown): Answer => ({ isAuthenticated: true, toAuth: () => auth });
  const refused = (reason: string): Answer => ({ isAuthenticated: false, reason, message: 'refused', toAuth: () => null });

  it('accepts a valid token and asks Clerk for the audience of THIS resource', async () => {
    const { verifier, calls } = verifierFor(signedIn({ userId: 'user_1', clientId: 'oauth_client_1', scopes: ['profile', 'email'] }));
    assert.deepEqual(await verifier.verify('opaque-token'), { ok: true, token: { userId: 'user_1', clientId: 'oauth_client_1', scopes: ['profile', 'email'] } });
    assert.deepEqual(calls, [{ authorization: 'Bearer opaque-token', audience: RESOURCE }]);
  });

  it('treats expired, malformed and wrong-audience tokens as invalid (401 + challenge), never as an outage', async () => {
    for (const reason of ['token-invalid', 'token-verification-failed', 'token-expired']) {
      const result = await verifierFor(refused(reason)).verifier.verify('t');
      assert.equal(result.ok, false);
      assert.equal((result as { kind: string }).kind, 'invalid', reason);
    }
  });

  it('treats identity-provider failures as unavailable (5xx without a challenge), so good tokens are not thrown away', async () => {
    for (const reason of ['unexpected-error', 'secret-key-invalid', 'remote-jwk-failed-to-load']) {
      assert.deepEqual(await verifierFor(refused(reason)).verifier.verify('t'), { ok: false, kind: 'unavailable', status: 503 }, reason);
    }
    assert.deepEqual(await verifierFor(Object.assign(new Error('boom'), { status: 429 })).verifier.verify('t'), { ok: false, kind: 'unavailable', status: 429 });
    assert.deepEqual(await verifierFor(new Error('ECONNRESET')).verifier.verify('t'), { ok: false, kind: 'unavailable', status: 503 });
  });

  it('refuses tokens that identify nobody and oversized tokens without calling Clerk', async () => {
    assert.equal((await verifierFor(signedIn({ clientId: 'c', scopes: [] })).verifier.verify('t')).ok, false);
    const big = verifierFor(signedIn({ userId: 'u' }));
    assert.equal((await big.verifier.verify('x'.repeat(9_000))).ok, false);
    assert.equal((await big.verifier.verify('')).ok, false);
    assert.equal(big.calls.length, 0);
  });
});

describe('resource and Clerk instance configuration', () => {
  it('accepts the public https URL ending in /mcp and derives the metadata URL', () => {
    const resource = parseMcpResourceUrl(RESOURCE, { production: true });
    assert.equal(resource.url, RESOURCE);
    assert.equal(resource.host, 'api.example.com');
    assert.equal(resource.metadataUrl, `https://api.example.com${MCP_METADATA_PATH}`);
  });

  it('rejects what would break discovery or the audience check', () => {
    for (const bad of ['not a url', 'ftp://api.example.com/mcp', 'https://api.example.com/', 'https://api.example.com/v1/mcp', 'https://api.example.com/mcp?x=1', 'https://u:p@api.example.com/mcp', 'https://api.example.com/mcp#x', 'http://api.example.com/mcp']) {
      assert.throws(() => parseMcpResourceUrl(bad, { production: false }), Error, bad);
    }
    assert.throws(() => parseMcpResourceUrl('http://localhost:3001/mcp', { production: true }), /https/);
    assert.equal(parseMcpResourceUrl('http://localhost:3001/mcp', { production: false }).host, 'localhost:3001');
  });

  it('reads the Frontend API (the authorization server) from a Clerk publishable key', () => {
    const key = `pk_test_${Buffer.from('lucky-owl-12.clerk.accounts.dev$').toString('base64')}`;
    assert.equal(clerkFrontendApiUrl(key), 'https://lucky-owl-12.clerk.accounts.dev');
    for (const bad of ['', 'sk_test_abc', 'pk_test_', `pk_test_${Buffer.from('no-dollar.example.com').toString('base64')}`, `pk_test_${Buffer.from('not a host$').toString('base64')}`]) {
      assert.throws(() => clerkFrontendApiUrl(bad), /publishable key/, bad);
    }
  });

  it('matches the Host header against the resource (case and default ports ignored) to stop DNS rebinding', () => {
    const https = parseMcpResourceUrl(RESOURCE, { production: true });
    assert.equal(hostMatches(https, 'API.example.com'), true);
    assert.equal(hostMatches(https, 'api.example.com:443'), true);
    assert.equal(hostMatches(https, 'evil.example.com'), false);
    assert.equal(hostMatches(https, 'api.example.com.evil.com'), false);
    assert.equal(hostMatches(https, undefined), false);
    assert.equal(hostMatches(parseMcpResourceUrl('http://localhost:3001/mcp', { production: false }), 'localhost:3001'), true);
    assert.equal(hostMatches(parseMcpResourceUrl('http://localhost:3001/mcp', { production: false }), 'localhost:3002'), false);
  });
});

describe('MCP endpoint over HTTP (OAuth challenge, CORS, Host check, kill switch, SDK client)', () => {
  const USER: User = { id: 'a0000000-0000-4000-8000-000000000001', clerkUserId: 'user_abc', email: 'maria@example.com', emailVerified: true, name: 'Maria', createdAt: new Date(), deletedAt: null };
  const SECRET = 'test-secret';
  let server: Server;
  let base = '';
  let resourceUrl = '';
  let verifier: FakeMcpTokenVerifier;
  let slowTool = false;
  let missingUser = false;
  let enabled = true;
  let timeoutMs = 5_000;

  const token = (claims: Partial<Parameters<FakeMcpTokenVerifier['mint']>[0]> = {}) => verifier.mint({ userId: 'user_abc', clientId: 'client_claude', scopes: ['profile'], ...claims });
  const call = (path: string, init: RequestInit & { host?: string } = {}) => {
    const { host, ...rest } = init;
    return fetch(`${base}${path}`, { ...rest, headers: { ...(host ? { host } : {}), ...(rest.headers as Record<string, string> | undefined) } });
  };
  const jsonRpc = (method: string, params: unknown = {}) => JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
  const mcpHeaders = (bearer?: string) => ({ 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) });

  before(async () => {
    const app = express();
    app.use(express.json());
    app.use((request, _response, next) => requestContext.run({ requestId: 'req-test-0001', ip: request.ip }, next));
    // The gateway reads its configuration at construction: it is rebuilt per request so each test can flip the switches
    const routes: { mcp?: (request: express.Request, response: express.Response) => Promise<void>; metadata?: (request: express.Request, response: express.Response) => void } = {};
    app.all('/mcp', (request, response, next) => routes.mcp!(request, response).catch(next));
    app.all(MCP_METADATA_PATH, (request, response, next) => {
      try {
        routes.metadata!(request, response);
      } catch (error) {
        next(error);
      }
    });
    app.use((error: Error & { code?: string }, _request: express.Request, response: express.Response, _next: express.NextFunction) => {
      response.status(error.constructor.name === 'NotFoundError' ? 404 : 500).json({ error: { code: error.constructor.name === 'NotFoundError' ? 'not_found' : 'internal_error' } });
    });
    server = await new Promise<Server>((resolve) => {
      const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
    });
    const port = (server.address() as { port: number }).port;
    base = `http://localhost:${port}`;
    resourceUrl = `${base}/mcp`;
    verifier = new FakeMcpTokenVerifier(SECRET, resourceUrl);

    const tool = defineTool({
      name: 'echo_actor',
      title: 'Echo',
      description: 'Returns who the audit trail would blame, for tests of the HTTP layer.',
      mode: 'read',
      permission: null,
      untrusted: false,
      input: z.strictObject({ text: z.string().max(20).describe('Any text') }),
      run: async ({ user, clientId }, input) => {
        if (slowTool) await new Promise((resolve) => setTimeout(resolve, 400));
        return { actor: requestContext.getStore()?.actor ?? null, user: user.id, clientId, said: (input).text };
      },
    });
    const service = new McpToolService({
      tools: [tool],
      resolver: {} as ResolveMcpTenant,
      limits: { consume: async () => ({ allowed: true, retryAfterSeconds: 0, degraded: false }) },
      log: () => undefined,
      observe: () => undefined,
    });
    const config = (): McpHttpConfig => ({
      enabled,
      resource: enabled ? parseMcpResourceUrl(resourceUrl, { production: false }) : null,
      authorizationServer: 'https://lucky-owl-12.clerk.accounts.dev',
      timeoutMs,
      version: 'test',
    });
    const users = {
      forClerkUser: async (clerkUserId: string): Promise<User> => {
        if (missingUser) throw new UnauthenticatedError('Account no longer exists');
        return { ...USER, clerkUserId };
      },
    };
    const limiter = new RateLimiter(new InMemoryRateLimitStore(), { name: 'mcp-http-test', limit: 10_000, windowMs: 60_000, onStoreError: 'open' });
    routes.mcp = (request, response) => new McpHttpGateway(config(), verifier, users, service, limiter).handleMcp(request, response);
    routes.metadata = (request, response) => new McpHttpGateway(config(), verifier, users, service, limiter).handleMetadata(request, response);
  });
  after(() => new Promise<void>((resolve) => server.close(() => resolve())));

  it('answers 401 with a Bearer challenge that points at the protected-resource metadata when there is no token', async () => {
    const response = await call('/mcp', { method: 'POST', headers: mcpHeaders(), body: jsonRpc('tools/list') });
    assert.equal(response.status, 401);
    const challenge = response.headers.get('www-authenticate')!;
    assert.match(challenge, /^Bearer /);
    assert.ok(challenge.includes(`resource_metadata="${base}${MCP_METADATA_PATH}"`), challenge);
    assert.ok(challenge.includes('scope="profile"'));
    assert.ok(!challenge.includes('error='), 'a request without credentials gets no error code (RFC 6750)');
  });

  it('answers 401 invalid_token for a bad, expired or wrong-audience token, and never reveals why', async () => {
    const tokens = [token().replace(/.$/, 'x'), token({ expiresAt: Math.floor(Date.now() / 1000) - 60 }), new FakeMcpTokenVerifier(SECRET, 'https://other.example.com/mcp').mint({ userId: 'u', clientId: 'c', scopes: ['profile'] }), 'garbage'];
    const descriptions = new Set<string>();
    for (const bearer of tokens) {
      const response = await call('/mcp', { method: 'POST', headers: mcpHeaders(bearer), body: jsonRpc('tools/list') });
      assert.equal(response.status, 401);
      assert.match(response.headers.get('www-authenticate')!, /error="invalid_token"/);
      descriptions.add(JSON.stringify(await response.json()));
    }
    assert.equal(descriptions.size, 1, 'every refusal looks the same: nothing says which check failed');
  });

  it('answers 403 insufficient_scope when the token lacks the profile scope', async () => {
    const response = await call('/mcp', { method: 'POST', headers: mcpHeaders(token({ scopes: ['email'] })), body: jsonRpc('tools/list') });
    assert.equal(response.status, 403);
    assert.match(response.headers.get('www-authenticate')!, /error="insufficient_scope"/);
  });

  it('answers a verification outage with 503/429 JSON and NO challenge (the client keeps its token)', async () => {
    verifier.outage = 503;
    const down = await call('/mcp', { method: 'POST', headers: mcpHeaders(token()), body: jsonRpc('tools/list') });
    assert.equal(down.status, 503);
    assert.equal(down.headers.get('www-authenticate'), null);
    assert.equal(((await down.json()) as { error: string }).error, 'server_error');
    verifier.outage = 429;
    const throttled = await call('/mcp', { method: 'POST', headers: mcpHeaders(token()), body: jsonRpc('tools/list') });
    assert.equal(throttled.status, 429);
    assert.equal(throttled.headers.get('www-authenticate'), null);
    assert.ok(throttled.headers.get('retry-after'));
    verifier.outage = null;
  });

  it('rejects a token whose user no longer exists', async () => {
    missingUser = true;
    const response = await call('/mcp', { method: 'POST', headers: mcpHeaders(token()), body: jsonRpc('tools/list') });
    missingUser = false;
    assert.equal(response.status, 401);
  });

  it('serves the RFC 9728 metadata publicly: resource, authorization server (Clerk) and scopes', async () => {
    const response = await call(MCP_METADATA_PATH);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      resource: resourceUrl,
      authorization_servers: ['https://lucky-owl-12.clerk.accounts.dev'],
      scopes_supported: ['profile'],
      bearer_methods_supported: ['header'],
      resource_name: 'Ponteguai',
    });
    assert.equal(response.headers.get('access-control-allow-origin'), '*');
    assert.equal((await call(MCP_METADATA_PATH, { method: 'POST' })).status, 405);
  });

  it('answers 404 on both routes while the kill switch is off', async () => {
    enabled = false;
    try {
      assert.equal((await call('/mcp', { method: 'POST', headers: mcpHeaders(token()), body: jsonRpc('tools/list') })).status, 404);
      assert.equal((await call(MCP_METADATA_PATH)).status, 404);
    } finally {
      enabled = true;
    }
  });

  it('refuses requests addressed to another host (DNS rebinding) with 421, before looking at any token', async () => {
    // fetch() ignores a Host header of its own: send the raw request
    const send = (path: string, host: string, headers: Record<string, string> = {}) =>
      new Promise<{ status: number; challenge: string | undefined }>((resolve, reject) => {
        const request = httpRequest({ host: '127.0.0.1', port: new URL(base).port, path, method: path === '/mcp' ? 'POST' : 'GET', headers: { host, ...headers } }, (response) => {
          response.resume();
          resolve({ status: response.statusCode!, challenge: response.headers['www-authenticate'] });
        });
        request.on('error', reject);
        request.end(path === '/mcp' ? jsonRpc('tools/list') : undefined);
      });
    const mcp = await send('/mcp', 'evil.example.com', mcpHeaders(token()));
    assert.equal(mcp.status, 421);
    assert.equal(mcp.challenge, undefined);
    assert.equal((await send(MCP_METADATA_PATH, 'evil.example.com')).status, 421);
    assert.equal((await send(MCP_METADATA_PATH, new URL(base).host)).status, 200);
  });

  it('answers CORS for any origin WITHOUT credentials, reflecting the headers the client asks for and exposing the challenge', async () => {
    const preflight = await call('/mcp', {
      method: 'OPTIONS',
      headers: { origin: 'https://claude.ai', 'access-control-request-method': 'POST', 'access-control-request-headers': 'authorization, content-type, mcp-method, mcp-name' },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), '*');
    assert.equal(preflight.headers.get('access-control-allow-credentials'), null, 'never cookies');
    assert.equal(preflight.headers.get('access-control-allow-headers'), 'authorization, content-type, mcp-method, mcp-name');
    assert.match(preflight.headers.get('access-control-expose-headers')!, /WWW-Authenticate/);
    assert.match(preflight.headers.get('access-control-expose-headers')!, /Mcp-Session-Id/);

    const hostile = await call('/mcp', { method: 'OPTIONS', headers: { 'access-control-request-headers': 'authorization, <x-evil>' } });
    assert.ok(!(hostile.headers.get('access-control-allow-headers') ?? '').includes('evil'));
    assert.match(hostile.headers.get('access-control-allow-headers') ?? '', /authorization/);

    const challenge = await call('/mcp', { method: 'POST', headers: { ...mcpHeaders(), origin: 'https://claude.ai' }, body: jsonRpc('tools/list') });
    assert.equal(challenge.headers.get('access-control-allow-origin'), '*');
    assert.match(challenge.headers.get('access-control-expose-headers')!, /WWW-Authenticate/);
  });

  it('is stateless: authenticated non-POST requests get 405', async () => {
    const response = await call('/mcp', { method: 'GET', headers: { authorization: `Bearer ${token()}`, accept: 'text/event-stream' } });
    assert.equal(response.status, 405);
    assert.match(response.headers.get('allow')!, /POST/);
    assert.equal((await call('/mcp', { method: 'DELETE', headers: { authorization: `Bearer ${token()}` } })).status, 405);
    assert.equal((await call('/mcp', { method: 'GET' })).status, 401, 'but without a token the answer is the challenge');
  });

  it('works with the official MCP SDK client: initialize, list tools, call a tool; the audit actor is the AI client acting for the user', async () => {
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(resourceUrl), { requestInit: { headers: { authorization: `Bearer ${token()}` } } }));
    try {
      const { tools } = await client.listTools();
      assert.deepEqual(tools.map((tool) => tool.name), ['echo_actor']);
      const result = await client.callTool({ name: 'echo_actor', arguments: { text: 'oi' } });
      const structured = result.structuredContent as { actor: { type: string; id: string; label: string }; clientId: string; said: string };
      assert.equal(result.isError, false);
      assert.equal(structured.said, 'oi');
      assert.equal(structured.actor.type, 'mcp');
      assert.equal(structured.actor.id, 'user_abc', 'the Clerk user id');
      assert.equal(structured.actor.label, 'm***@example.com via client_claude');
      const bad = await client.callTool({ name: 'echo_actor', arguments: { nope: 1 } });
      assert.equal(bad.isError, true);
      assert.equal((bad.structuredContent as { error: { code: string } }).error.code, 'invalid_input');
    } finally {
      await client.close();
    }
  });

  it('gives up on a request that takes longer than the timeout with a 504', async () => {
    slowTool = true;
    timeoutMs = 100;
    try {
      const response = await call('/mcp', { method: 'POST', headers: mcpHeaders(token()), body: jsonRpc('tools/call', { name: 'echo_actor', arguments: { text: 'x' } }) });
      assert.equal(response.status, 504);
    } finally {
      slowTool = false;
      timeoutMs = 5_000;
    }
  });
});
