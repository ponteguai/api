/** Path prefix of the versioned API (dashboard and public endpoints). Bump it only for breaking changes. */
export const API_PREFIX = 'v1';

/**
 * Routes that stay outside the version prefix: they are configured in other systems (provider webhooks, load balancers,
 * Prometheus) or fixed by a standard (the MCP endpoint and its RFC 9728 metadata document must
 * be found at the URLs the OAuth clients derive from the resource URL), so they must never need re-registering.
 */
export const UNVERSIONED_ROUTES = ['health', 'health/*path', 'metrics', 'webhooks/*path', 'mcp', '.well-known/oauth-protected-resource/mcp'];
