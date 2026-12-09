import { RESERVED_SLUGS } from '../../tenancy/domain/slug';
import { normalizeHost } from './store-domain';

export type HostTarget =
  | { mode: 'custom_domain'; hostname: string }
  | { mode: 'path'; slug: string };

const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{1,38})[a-z0-9]$/;

const validSlug = (slug: string | null | undefined): string | null => {
  const value = slug?.trim().toLowerCase();
  return value && SLUG_RE.test(value) && !value.includes('--') && !RESERVED_SLUGS.has(value) ? value : null;
};

/**
 * Decides how a storefront request maps to a store:
 *  - `<platform>/<slug>` (path) or a tenant's own hostname (custom domain).
 * Any other host at or under the platform domain (`foo.<platform>`) is never a store: platform subdomains are not served.
 * Returns null when the request cannot belong to any store.
 */
export function classifyHost(rawHost: string | undefined, slugParam: string | undefined, platformDomain: string | null): HostTarget | null {
  const host = rawHost ? normalizeHost(rawHost) : '';

  if (platformDomain === null) {
    // Development without a platform domain: a slug is enough, otherwise try the host as a custom domain
    const slug = validSlug(slugParam);
    if (slug) return { mode: 'path', slug };
    return host ? { mode: 'custom_domain', hostname: host } : null;
  }

  if (host === platformDomain || host === `www.${platformDomain}`) {
    const slug = validSlug(slugParam);
    return slug ? { mode: 'path', slug } : null;
  }

  if (host.endsWith(`.${platformDomain}`)) return null;

  return host ? { mode: 'custom_domain', hostname: host } : null;
}
