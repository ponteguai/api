import { ValidationError } from '../../../shared/domain/errors';

// Slugs are used in `platform-domain.com/<slug>`, so they must not collide with platform routes.
export const RESERVED_SLUGS: ReadonlySet<string> = new Set([
  'about', 'account', 'admin', 'api', 'app', 'assets', 'auth', 'billing', 'blog', 'cart', 'cdn',
  'checkout', 'dashboard', 'docs', 'health', 'help', 'internal', 'login', 'logout', 'mail', 'manual', 'mcp',
  'metrics', 'oauth', 'openapi', 'pricing', 'privacidade', 'privacy', 'public', 'reference', 'register', 'settings', 'signup', 'static',
  'status', 'support', 'termos', 'terms', 'webhook', 'webhooks', 'www', '_next',
]);

const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{1,38})[a-z0-9]$/;

export function normalizeSlug(raw: unknown): string {
  if (typeof raw !== 'string') throw new ValidationError('slug must be a string');
  const slug = raw.trim().toLowerCase();
  if (!SLUG_RE.test(slug) || slug.includes('--')) {
    throw new ValidationError(
      'slug must have 3-40 characters: lowercase letters, digits and single hyphens, not starting or ending with a hyphen',
    );
  }
  if (RESERVED_SLUGS.has(slug)) throw new ValidationError(`slug "${slug}" is reserved`);
  return slug;
}
