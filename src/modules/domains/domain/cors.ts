import { normalizeHost } from './store-domain';

export interface ParsedOrigin {
  host: string;
  loopback: boolean;
  /** Normalized `scheme://host[:port]`, the exact value to echo back. */
  origin: string;
}

/** Parses the `Origin` header. Anything that is not a plain http(s) origin (including "null") is rejected. */
export function parseOrigin(raw: string | undefined): ParsedOrigin | null {
  if (!raw || raw.length > 300) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    return null;
  }
  const host = normalizeHost(url.hostname);
  if (!host) return null;
  const loopback = host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
  return { host, loopback, origin: url.origin };
}

export interface CorsStore {
  storeId: string;
  slug: string;
  /** One active (verified) custom hostname, if any. A store can have more: those are matched by lookup. */
  customHostname: string | null;
  /** Exact origins (`https://shop.example.com`) the store owner allowed for a frontend hosted elsewhere. */
  allowedOrigins: string[];
}

/** Hosts of the platform itself: `<platform>/<slug>` serves every store from the platform domain. */
export const isPlatformHost = (host: string, platformDomain: string | null): boolean =>
  platformDomain !== null && (host === platformDomain || host === `www.${platformDomain}`);

/** Whether a page served from `host` is one of the places this store lives: its custom domain or the platform (`<platform>/<slug>`). */
export function isStoreHost(host: string, store: CorsStore, platformDomain: string | null): boolean {
  if (store.customHostname !== null && host === store.customHostname) return true;
  return isPlatformHost(host, platformDomain);
}
