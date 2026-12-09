import { Logger } from '@nestjs/common';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Request, Response } from 'express';
import { NotFoundError, UnauthenticatedError } from '../../../shared/domain/errors';
import type { RateLimiter } from '../../../shared/infrastructure/http/rate-limit';
import { bindRequestActor, bindRequestIdentity } from '../../../shared/infrastructure/observability/request-context';
import { maskEmail } from '../../audit/domain/audit';
import type { AuthenticateToken } from '../../identity/application/account-use-cases';
import type { McpTokenVerifier } from '../application/ports';
import type { McpSession, McpToolService } from '../application/tool-service';
import { hostMatches, MCP_REQUIRED_SCOPES, type McpResource } from '../domain/resource';
import { createMcpServer } from './mcp-server';

export interface McpHttpConfig {
  enabled: boolean;
  /** Where the endpoint lives and who must have issued the tokens; null while the server is off. */
  resource: McpResource | null;
  /** The OAuth authorization server (Clerk's Frontend API) clients are sent to. */
  authorizationServer: string | null;
  timeoutMs: number;
  version: string;
}

const ALLOWED_METHODS = 'GET, POST, DELETE, OPTIONS';
const DEFAULT_ALLOWED_HEADERS = 'authorization, content-type, accept, mcp-protocol-version, mcp-session-id, mcp-method, mcp-name, last-event-id';
const HEADER_LIST = /^[A-Za-z0-9-]+(?:\s*,\s*[A-Za-z0-9-]+)*$/;
/** Header names, comma separated: the only thing a preflight may ask us to allow (never reflect anything else). */
const MAX_REQUESTED_HEADERS = 400;

const jsonRpcError = (code: number, message: string) => ({ jsonrpc: '2.0', error: { code, message }, id: null });

/**
 * The HTTP face of the MCP server: CORS for any origin (bearer tokens only, never cookies), the DNS-rebinding check, OAuth
 * bearer authentication with RFC 9728 challenges, and one stateless MCP server per request. The route sits outside the
 * `/v1` prefix and outside any Clerk session middleware: its only credential is the OAuth access token.
 */
export class McpHttpGateway {
  private readonly logger = new Logger('Mcp');

  constructor(
    private readonly config: McpHttpConfig,
    private readonly verifier: McpTokenVerifier,
    private readonly users: Pick<AuthenticateToken, 'forClerkUser'>,
    private readonly service: McpToolService,
    private readonly ipLimiter: RateLimiter,
  ) {}

  /** `/mcp`: every method reaches this handler so that a request without a token always gets the 401 challenge. */
  async handleMcp(request: Request, response: Response): Promise<void> {
    const resource = this.requireEnabled();
    this.applyCors(request, response);
    if (!(await this.admit(request, response, resource))) return;
    if (request.method === 'OPTIONS') {
      response.status(204).end();
      return;
    }

    const bearer = /^Bearer\s+(\S+)$/i.exec(request.headers.authorization ?? '');
    if (!bearer) {
      this.challenge(response, resource, request.headers.authorization ? 'invalid_token' : null, request.headers.authorization ? 'Send the OAuth access token as "Authorization: Bearer <token>".' : null);
      return;
    }

    const verdict = await this.verifier.verify(bearer[1]!);
    if (!verdict.ok) {
      if (verdict.kind === 'unavailable') {
        this.logger.warn(`token verification unavailable (HTTP ${verdict.status})`);
        if (verdict.status === 429) response.setHeader('Retry-After', '5');
        // No challenge: the client's token may be fine, so it must not be thrown away
        response.status(verdict.status).json({ error: 'server_error', error_description: 'The identity provider could not verify the token right now. Try again in a moment.' });
        return;
      }
      this.logger.debug(`token refused: ${verdict.description}`);
      this.challenge(response, resource, 'invalid_token', 'The access token is invalid or expired. Sign in again.');
      return;
    }
    const missing = MCP_REQUIRED_SCOPES.filter((scope) => !verdict.token.scopes.includes(scope));
    if (missing.length > 0) {
      response.status(403).setHeader('WWW-Authenticate', `Bearer error="insufficient_scope", scope="${MCP_REQUIRED_SCOPES.join(' ')}", resource_metadata="${resource.metadataUrl}"`);
      response.json({ error: 'insufficient_scope', error_description: `The access token needs the scope(s): ${MCP_REQUIRED_SCOPES.join(' ')}.` });
      return;
    }

    let user;
    try {
      user = await this.users.forClerkUser(verdict.token.userId);
    } catch (error) {
      if (error instanceof UnauthenticatedError) {
        this.challenge(response, resource, 'invalid_token', 'The account of this token no longer exists.');
        return;
      }
      this.logger.error(`could not load the user of a verified token: ${error instanceof Error ? error.name : 'unknown error'}`);
      response.status(503).json({ error: 'server_error', error_description: 'Temporarily unavailable.' });
      return;
    }
    bindRequestIdentity({ userId: user.id });
    // Every change made through this request is written to the audit trail under this actor
    bindRequestActor({ type: 'mcp', id: user.clerkUserId, label: `${user.email ? maskEmail(user.email) : user.clerkUserId} via ${verdict.token.clientId}` });

    if (request.method !== 'POST') {
      // The server is stateless: there is no session to resume (GET) or end (DELETE)
      response.status(405).setHeader('Allow', 'POST, OPTIONS').json(jsonRpcError(-32000, 'Method not allowed: the MCP server is stateless, send JSON-RPC messages with POST.'));
      return;
    }

    await this.serve(request, response, { user, clientId: verdict.token.clientId });
  }

  /** RFC 9728 protected resource metadata: tells clients which authorization server issues tokens for this resource. Public. */
  handleMetadata(request: Request, response: Response): void {
    const resource = this.requireEnabled();
    this.applyCors(request, response);
    if (!hostMatches(resource, request.host)) {
      response.status(421).json({ error: 'misdirected_request' });
      return;
    }
    if (request.method === 'OPTIONS') {
      response.status(204).end();
      return;
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.status(405).setHeader('Allow', 'GET, HEAD, OPTIONS').json({ error: 'method_not_allowed' });
      return;
    }
    response.setHeader('Cache-Control', 'public, max-age=300');
    response.status(200).json({
      resource: resource.url,
      authorization_servers: [this.config.authorizationServer],
      scopes_supported: [...MCP_REQUIRED_SCOPES],
      bearer_methods_supported: ['header'],
      resource_name: 'Ponteguai',
    });
  }

  private requireEnabled(): McpResource {
    // The global kill switch: with MCP_ENABLED off the endpoint does not exist
    if (!this.config.enabled || !this.config.resource) throw new NotFoundError('Route');
    return this.config.resource;
  }

  /** CORS: any origin may call, with a bearer token only. Credentials (cookies) are never allowed. */
  private applyCors(request: Request, response: Response): void {
    response.setHeader('Access-Control-Allow-Origin', '*');
    response.setHeader('Access-Control-Expose-Headers', 'WWW-Authenticate, Mcp-Session-Id');
    if (request.method !== 'OPTIONS') return;
    const requested = request.headers['access-control-request-headers'];
    response.setHeader('Access-Control-Allow-Methods', ALLOWED_METHODS);
    // Clients add headers of their own (Mcp-Method, Mcp-Name, ...): reflect what is asked, as long as it is a plain header list
    response.setHeader('Access-Control-Allow-Headers', typeof requested === 'string' && requested.length <= MAX_REQUESTED_HEADERS && HEADER_LIST.test(requested) ? requested : DEFAULT_ALLOWED_HEADERS);
    response.setHeader('Access-Control-Max-Age', '600');
    response.vary('Access-Control-Request-Headers');
  }

  /** DNS-rebinding guard and the per-IP ceiling. Returns false when it already answered. */
  private async admit(request: Request, response: Response, resource: McpResource): Promise<boolean> {
    if (!hostMatches(resource, request.host)) {
      response.status(421).json({ error: 'misdirected_request', error_description: 'This server only answers on its configured address.' });
      return false;
    }
    const limit = await this.ipLimiter.consume(request.ip ?? 'unknown');
    if (limit.allowed) return true;
    response.setHeader('Retry-After', String(limit.retryAfterSeconds));
    response.status(429).json({ error: 'rate_limited', error_description: 'Too many requests.' });
    return false;
  }

  private challenge(response: Response, resource: McpResource, error: 'invalid_token' | null, description: string | null): void {
    const parts = [`resource_metadata="${resource.metadataUrl}"`, `scope="${MCP_REQUIRED_SCOPES.join(' ')}"`];
    if (error) parts.unshift(`error="${error}"`);
    response.setHeader('WWW-Authenticate', `Bearer ${parts.join(', ')}`);
    response.status(401).json({ error: error ?? 'unauthorized', error_description: description ?? 'Authorization is required: sign in with the OAuth flow of this resource.' });
  }

  private async serve(request: Request, response: Response, session: McpSession): Promise<void> {
    // A fresh server and transport per request: no state is shared between users or calls
    const server = createMcpServer(this.service, session, this.config.version);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    const timer = setTimeout(() => {
      if (response.headersSent) return;
      response.status(504).json(jsonRpcError(-32001, 'The request took too long and was abandoned. Tools that change data may still complete: check before retrying.'));
    }, this.config.timeoutMs);
    timer.unref();
    const cleanup = () => {
      clearTimeout(timer);
      void transport.close().catch(() => undefined);
      void server.close().catch(() => undefined);
    };
    response.on('close', cleanup);
    try {
      await server.connect(transport);
      await transport.handleRequest(request, response, request.body);
    } catch (error) {
      cleanup();
      this.logger.error(`MCP transport failure: ${error instanceof Error ? error.name : 'unknown error'}`);
      if (!response.headersSent) response.status(500).json(jsonRpcError(-32603, 'Internal error'));
    }
  }
}
