/** The public identity of the MCP endpoint: where clients connect, who must have issued their tokens, and how they find out. */

/** The only path the endpoint is served on: the API host must route it unmodified. */
export const MCP_PATH = '/mcp';
/** RFC 9728: the metadata document of the resource at `/mcp` lives at this well-known path. */
export const MCP_METADATA_PATH = '/.well-known/oauth-protected-resource/mcp';
/** Scopes every token must carry (the OpenID `profile` scope: it identifies the user, nothing more). */
export const MCP_REQUIRED_SCOPES: readonly string[] = ['profile'];

export interface McpResource {
  /** Exactly what clients enter, and the audience (`aud`) every token must carry. */
  url: string;
  /** `host[:port]` with default ports removed: what the `Host` header of a legitimate request looks like. */
  host: string;
  origin: string;
  metadataUrl: string;
}

const LOOPBACK = /^(localhost|127\.0\.0\.1|\[::1\])$/;

/** Throws an Error whose message says what is wrong, for the environment validation and the doctor. */
export function parseMcpResourceUrl(raw: string, options: { production: boolean }): McpResource {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('MCP_RESOURCE_URL must be an absolute URL such as https://api.example.com/mcp');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('MCP_RESOURCE_URL must be an http(s) URL');
  if (url.protocol === 'http:' && (options.production || !LOOPBACK.test(url.hostname))) {
    throw new Error('MCP_RESOURCE_URL must use https (plain http is only accepted for localhost outside production)');
  }
  if (url.username || url.password) throw new Error('MCP_RESOURCE_URL must not contain credentials');
  if (url.search || url.hash) throw new Error('MCP_RESOURCE_URL must not have a query string or a fragment');
  if (url.pathname !== MCP_PATH) throw new Error(`MCP_RESOURCE_URL must end in ${MCP_PATH}: the API serves the endpoint there and nowhere else`);
  return { url: url.href, host: url.host, origin: url.origin, metadataUrl: `${url.origin}${MCP_METADATA_PATH}` };
}

/**
 * The Frontend API of a Clerk instance (the OAuth authorization server clients are sent to), read from its publishable key:
 * `pk_(test|live)_` + base64(`<host>$`).
 */
export function clerkFrontendApiUrl(publishableKey: string): string {
  const match = /^pk_(?:test|live)_([A-Za-z0-9+/_-]+={0,2})$/.exec(publishableKey);
  const decoded = match ? Buffer.from(match[1]!.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8') : '';
  const host = decoded.endsWith('$') ? decoded.slice(0, -1) : '';
  if (!/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}$/i.test(host)) throw new Error('CLERK_PUBLISHABLE_KEY is not a valid Clerk publishable key (pk_test_... or pk_live_...)');
  return `https://${host.toLowerCase()}`;
}

/** Compares the `Host` header of a request with the configured resource (default ports ignored, case-insensitive). */
export function hostMatches(resource: Pick<McpResource, 'host' | 'origin'>, hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  try {
    return new URL(`${new URL(resource.origin).protocol}//${hostHeader}`).host.toLowerCase() === resource.host.toLowerCase();
  } catch {
    return false;
  }
}
