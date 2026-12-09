import { isIPv4 } from 'node:net';
import { Logger } from '@nestjs/common';
import { GatewayError, RateLimitedError } from '../../../shared/domain/errors';
import type { DomainProvisioner, ProvisionResult } from '../application/ports';
import type { DnsInstruction } from '../domain/store-domain';

export const DEFAULT_VERCEL_API_URL = 'https://api.vercel.com';

/** Vercel's documented defaults, used only when its configuration endpoint recommends nothing for a hostname. */
const FALLBACK_CNAME = 'cname.vercel-dns.com';
const FALLBACK_APEX_IPV4 = '76.76.21.21';
const DEFAULT_RETRY_AFTER_SECONDS = 60;
const MAX_RETRY_AFTER_SECONDS = 3_600;
const HOSTNAME_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export interface VercelDomainOptions {
  apiToken: string;
  /** Project (id or name) that holds every tenant domain: the storefront. */
  projectId: string;
  teamId?: string;
  /** Tests and fakes only. */
  apiUrl?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  /** Receives one line per provider failure (status and error code only, the token masked). */
  log?: (message: string) => void;
  now?: () => number;
}

interface ProjectDomain {
  name?: string;
  apexName?: string;
  verified?: boolean;
  verification?: { type?: string; domain?: string; value?: string }[];
}

interface DomainConfig {
  misconfigured: boolean;
  recommendedCNAME: { rank: number; value: string }[];
  recommendedIPv4: { rank: number; value: string[] }[];
}

interface Reply {
  status: number;
  body: unknown;
  headers: Headers;
}

const asRecord = (value: unknown): Record<string, unknown> => (typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {});

function errorCodeOf(body: unknown): string | null {
  const code = asRecord(asRecord(body).error).code;
  return typeof code === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(code) ? code : null;
}

const VERIFY_REASONS: Record<string, string> = {
  missing_txt_record: 'The TXT record was not found yet: add it at your DNS provider and check again once it has propagated',
  txt_on_wrong_domain: 'The TXT record is on the root domain: it must be on the _vercel subdomain shown below',
  incorrect_txt_record: 'A TXT record exists on the _vercel subdomain but its value is wrong: use exactly the value shown below',
  txt_on_another_project: 'The TXT record for this store is valid, but the one for another Vercel project is still in your DNS: remove the old one',
  existing_project_domain: 'This domain is verified on another Vercel project: add the TXT record shown below to prove it is yours',
  invalid_project: 'This domain already belongs to another project of the platform: contact support',
};

/**
 * Custom domains through Vercel for Platforms: the storefront's Vercel project holds every tenant domain, Vercel issues and
 * renews the certificates once the tenant has set their DNS. Raw Vercel responses and the token never leave this class: every
 * message it raises or logs is built from fixed text plus an HTTP status or an error code.
 */
export class VercelDomainProvisioner implements DomainProvisioner {
  readonly provider = 'vercel' as const;
  private readonly baseUrl: string;
  private readonly doFetch: typeof fetch;
  private readonly now: () => number;

  constructor(private readonly options: VercelDomainOptions) {
    this.baseUrl = (options.apiUrl ?? DEFAULT_VERCEL_API_URL).replace(/\/+$/, '');
    this.doFetch = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
  }

  async register(hostname: string): Promise<ProvisionResult> {
    const added = await this.request('POST', `/v10/projects/${encodeURIComponent(this.options.projectId)}/domains`, {}, { name: hostname });
    if (added.status === 200) return this.describe(hostname, asRecord(added.body));

    if (added.status === 409) {
      // Already attached to OUR project (a retry, or a lost response): adopt its state. Otherwise it is held elsewhere.
      const existing = await this.request('GET', this.projectPath(hostname));
      if (existing.status === 200) return this.describe(hostname, asRecord(existing.body));
      if (existing.status !== 404) this.unexpected('get project domain', existing);
      this.note('add project domain', added);
      return this.failed('This domain is already assigned to another Vercel project or is not allowed: contact support');
    }
    if (added.status === 400 && !/deployment/i.test(errorCodeOf(added.body) ?? '')) {
      this.note('add project domain', added);
      return this.failed('This is not a valid domain name for a store');
    }
    if (added.status === 403 && /domain/i.test(errorCodeOf(added.body) ?? '')) {
      this.note('add project domain', added);
      return this.failed('This domain belongs to another account and cannot be added without proving ownership: contact support');
    }
    return this.unexpected('add project domain', added);
  }

  async check(domain: { hostname: string; providerId: string | null }): Promise<ProvisionResult> {
    const current = await this.request('GET', this.projectPath(domain.hostname));
    if (current.status === 404) return this.register(domain.hostname);
    if (current.status !== 200) return this.unexpected('get project domain', current);

    const projectDomain = asRecord(current.body) as ProjectDomain;
    if (projectDomain.verified === true) return this.describe(domain.hostname, projectDomain);

    const verification = await this.request('POST', `${this.projectPath(domain.hostname)}/verify`);
    if (verification.status === 200) {
      const verified = asRecord(verification.body).verified === true;
      return this.describe(domain.hostname, { ...projectDomain, verified, ...(verified ? { verification: [] } : {}) });
    }
    if (verification.status === 400) {
      const code = errorCodeOf(verification.body);
      this.note('verify project domain', verification);
      if (code === 'domain_does_not_exist') return this.register(domain.hostname);
      return this.describe(domain.hostname, projectDomain, (code && VERIFY_REASONS[code]) || 'Ownership verification did not pass yet: check the TXT record below');
    }
    return this.unexpected('verify project domain', verification);
  }

  async remove(domain: { hostname: string }): Promise<'removed'> {
    const reply = await this.request('DELETE', this.projectPath(domain.hostname));
    if (reply.status >= 200 && reply.status < 300) return 'removed';
    if (reply.status === 404) return 'removed';
    return this.unexpected('remove project domain', reply);
  }

  /** Turns Vercel's project-domain state and recommended DNS into our status and the records the tenant must create. */
  private async describe(hostname: string, domain: ProjectDomain, verifyReason?: string): Promise<ProvisionResult> {
    const verified = domain.verified === true;
    // For an unverified domain the ownership challenge is the actionable part: do not lose it because the recommendations are unavailable
    const config = verified ? await this.domainConfig(hostname) : await this.domainConfig(hostname).catch((error: unknown) => rethrowRateLimit(error));
    const routing = routingInstructions(hostname, domain.apexName, config);

    if (!verified) {
      const challenges = (domain.verification ?? [])
        .filter((entry) => entry.type?.toUpperCase() === 'TXT' && entry.domain && entry.value)
        .map((entry): DnsInstruction => ({ type: 'TXT', host: entry.domain!, value: entry.value!, purpose: 'Proves you own this domain (it is already in use on Vercel); can be removed once the domain is active' }));
      return {
        providerId: hostname,
        status: 'pending',
        dnsInstructions: [...challenges, ...routing],
        statusReason: verifyReason ?? 'Ownership verification required: add the TXT record below, then check again',
      };
    }
    if (config?.misconfigured !== false) {
      return { providerId: hostname, status: 'pending', dnsInstructions: routing, statusReason: `DNS for ${hostname} does not point to the store yet: add the record below (it can take a while to propagate)` };
    }
    return { providerId: hostname, status: 'active', dnsInstructions: routing, statusReason: null };
  }

  private async domainConfig(hostname: string): Promise<DomainConfig> {
    const reply = await this.request('GET', `/v6/domains/${encodeURIComponent(hostname)}/config`, { projectIdOrName: this.options.projectId });
    if (reply.status !== 200) return this.unexpected('get domain configuration', reply);
    const body = asRecord(reply.body);
    return {
      misconfigured: body.misconfigured === true,
      recommendedCNAME: (Array.isArray(body.recommendedCNAME) ? body.recommendedCNAME : []).map((item) => {
        const entry = asRecord(item);
        return { rank: Number(entry.rank) || 99, value: typeof entry.value === 'string' ? entry.value : '' };
      }),
      recommendedIPv4: (Array.isArray(body.recommendedIPv4) ? body.recommendedIPv4 : []).map((item) => {
        const entry = asRecord(item);
        return { rank: Number(entry.rank) || 99, value: (Array.isArray(entry.value) ? (entry.value as unknown[]) : []).filter((ip): ip is string => typeof ip === 'string') };
      }),
    };
  }

  private projectPath(hostname: string): string {
    return `/v9/projects/${encodeURIComponent(this.options.projectId)}/domains/${encodeURIComponent(hostname)}`;
  }

  private async request(method: 'GET' | 'POST' | 'DELETE', path: string, query: Record<string, string> = {}, body?: unknown): Promise<Reply> {
    const params = new URLSearchParams(query);
    if (this.options.teamId) params.set('teamId', this.options.teamId);
    const queryString = params.toString();
    try {
      const response = await this.doFetch(`${this.baseUrl}${path}${queryString ? `?${queryString}` : ''}`, {
        method,
        headers: { authorization: `Bearer ${this.options.apiToken}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 10_000),
      });
      let parsed: unknown = null;
      try {
        parsed = await response.json();
      } catch {
        // empty or non-JSON body
      }
      return { status: response.status, body: parsed, headers: response.headers };
    } catch (error) {
      const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
      this.log(`Vercel ${method} request failed (${timedOut ? 'timeout' : 'network error'})`);
      throw new GatewayError(timedOut ? 'The domain provider did not answer in time: try again in a moment' : 'Could not reach the domain provider: try again in a moment');
    }
  }

  private unexpected(action: string, reply: Reply): never {
    this.note(action, reply);
    if (reply.status === 429) {
      throw new RateLimitedError('The domain provider is limiting how many domains can be added right now: try again later', this.retryAfterSeconds(reply.headers));
    }
    if (reply.status === 401 || reply.status === 403) throw new GatewayError('The domain provider rejected the platform credentials: contact support');
    if (reply.status === 402) throw new GatewayError('The domain provider account needs attention: contact support');
    throw new GatewayError(`The domain provider answered with an error (HTTP ${reply.status}): try again in a moment`);
  }

  private retryAfterSeconds(headers: Headers): number {
    const retryAfter = Number(headers.get('retry-after'));
    const reset = Number(headers.get('x-ratelimit-reset'));
    const seconds = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : Number.isFinite(reset) && reset > 0 ? reset - this.now() / 1000 : DEFAULT_RETRY_AFTER_SECONDS;
    return Math.min(MAX_RETRY_AFTER_SECONDS, Math.max(1, Math.ceil(seconds)));
  }

  private failed(reason: string): ProvisionResult {
    return { providerId: null, status: 'failed', dnsInstructions: [], statusReason: reason };
  }

  private note(action: string, reply: Reply): void {
    const code = errorCodeOf(reply.body);
    this.log(`Vercel ${action} answered HTTP ${reply.status}${code ? ` (${code})` : ''}`);
  }

  private log(message: string): void {
    const line = message.split(this.options.apiToken).join('[redacted]');
    if (this.options.log) this.options.log(line);
    else new Logger(VercelDomainProvisioner.name).warn(line);
  }
}

/** Keeps a rate limit visible to the caller; any other failure just means "no recommendations". */
function rethrowRateLimit(error: unknown): null {
  if (error instanceof RateLimitedError) throw error;
  return null;
}

function routingInstructions(hostname: string, apexName: string | undefined, config: DomainConfig | null): DnsInstruction[] {
  const isApex = apexName ? apexName === hostname : hostname.split('.').length === 2;
  if (isApex) {
    const preferred = [...(config?.recommendedIPv4 ?? [])].sort((a, b) => a.rank - b.rank).find((entry) => entry.value.some(isIPv4));
    const addresses = preferred ? preferred.value.filter(isIPv4) : [FALLBACK_APEX_IPV4];
    return addresses.map((value): DnsInstruction => ({ type: 'A', host: hostname, value, purpose: 'Points the root domain to your store' }));
  }
  const target = [...(config?.recommendedCNAME ?? [])]
    .sort((a, b) => a.rank - b.rank)
    .map((entry) => entry.value.trim().toLowerCase().replace(/\.$/, ''))
    .find((value) => HOSTNAME_RE.test(value));
  return [{ type: 'CNAME', host: hostname, value: target ?? FALLBACK_CNAME, purpose: 'Points the subdomain to your store' }];
}
