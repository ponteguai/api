import { ValidationError } from '../../../shared/domain/errors';

export type DomainStatus = 'pending' | 'active' | 'failed';
/** `vercel`: the storefront's Vercel project; `development`: no external service (non-production only). */
export type DomainProviderName = 'vercel' | 'development';

/** A DNS record the tenant must create at their DNS provider. `host` is the full name of the record. */
export interface DnsInstruction {
  type: 'CNAME' | 'A' | 'TXT';
  host: string;
  value: string;
  purpose: string;
}

export interface StoreDomain {
  id: string;
  tenantId: string;
  storeId: string;
  hostname: string;
  status: DomainStatus;
  /** Why the domain is not active (what is missing or wrong); null once active. */
  statusReason: string | null;
  provider: DomainProviderName;
  providerId: string | null;
  dnsInstructions: DnsInstruction[];
  verifiedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export const MAX_DOMAINS_PER_STORE = 5;

const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const TLD_RE = /^(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/;
const NON_PUBLIC_SUFFIXES = ['local', 'localhost', 'internal', 'test', 'example', 'invalid', 'lan', 'home', 'corp'];

/** Lowercases and strips the port/trailing dot from a Host header value. */
export function normalizeHost(raw: string): string {
  return raw.trim().toLowerCase().replace(/:\d+$/, '').replace(/\.$/, '');
}

/**
 * Validates a hostname a tenant wants to serve a store on. Only plain public hostnames are accepted:
 * no schemes, paths, ports, wildcards or IPs, and nothing under the platform's own domain.
 */
export function parseCustomHostname(raw: unknown, platformDomain: string | null = null): string {
  if (typeof raw !== 'string') throw new ValidationError('hostname must be a string');
  const hostname = raw.trim().toLowerCase().replace(/\.$/, '');
  if (/[\s/:@*?#]/.test(hostname)) {
    throw new ValidationError('enter only the hostname, e.g. loja.example.com (no http://, paths, ports or wildcards)');
  }
  if (hostname.length === 0 || hostname.length > 253) throw new ValidationError('hostname has an invalid length');

  const labels = hostname.split('.');
  if (labels.length < 2 || !labels.every((label) => LABEL_RE.test(label))) {
    throw new ValidationError('hostname is not a valid domain name');
  }
  const tld = labels[labels.length - 1]!;
  if (!TLD_RE.test(tld) || NON_PUBLIC_SUFFIXES.includes(tld)) {
    throw new ValidationError('hostname must be a public domain name');
  }
  if (platformDomain && (hostname === platformDomain || hostname.endsWith(`.${platformDomain}`))) {
    throw new ValidationError(`${platformDomain} and its subdomains cannot be used as a custom domain: your store is served at ${platformDomain}/<slug>`);
  }
  return hostname;
}
