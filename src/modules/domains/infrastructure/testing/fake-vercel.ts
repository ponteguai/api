import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface RecordedRequest {
  method: string;
  path: string;
  query: Record<string, string>;
  authorization: string | undefined;
  body: unknown;
}

interface Scripted {
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
}

interface FakeDomain {
  verified: boolean;
  /** Needs a TXT challenge (the hostname is in use on another Vercel account). */
  challenge: boolean;
}

/**
 * A small fake of the Vercel REST endpoints the API uses (add / get / verify / remove project domain, domain configuration,
 * user, project and project domains), for adapter tests and for pointing an e2e stack at it (the adapter's `apiUrl` option, or the e2e fetch redirect).
 * Control it through `dnsConfigured`, `txtPublished`, `foreignHostnames` and `script`.
 */
export class FakeVercel {
  readonly requests: RecordedRequest[] = [];
  readonly domains = new Map<string, FakeDomain>();
  /** Hostnames whose DNS already points at Vercel (so the configuration endpoint reports them as not misconfigured). */
  readonly dnsConfigured = new Set<string>();
  /** Hostnames held by another Vercel account: adding them needs the TXT challenge. */
  readonly foreignHostnames = new Set<string>();
  /** Hostnames whose TXT challenge the tenant already published. */
  readonly txtPublished = new Set<string>();
  /** Answers served (once each, in order) to the next request whose "METHOD /path-prefix" matches the key. */
  readonly script = new Map<string, Scripted[]>();
  plan: string | undefined = 'pro';
  validToken = 'vercel_test_token';
  projectId = 'prj_store';
  private server: Server | undefined;

  async start(): Promise<string> {
    this.server = createServer((request, response) => {
      this.handle(request, response).catch(() => {
        response.writeHead(500).end();
      });
    });
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    this.server?.closeAllConnections();
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', 'http://localhost');
    const method = request.method ?? 'GET';
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    this.requests.push({ method, path: url.pathname, query: Object.fromEntries(url.searchParams), authorization: request.headers.authorization, body: raw ? JSON.parse(raw) : null });

    const send = (status: number, body?: unknown, headers: Record<string, string> = {}) => {
      response.writeHead(status, { 'content-type': 'application/json', ...headers });
      response.end(body === undefined ? '' : JSON.stringify(body));
    };

    for (const [key, queue] of this.script) {
      const [scriptedMethod, prefix] = key.split(' ') as [string, string];
      if (scriptedMethod === method && url.pathname.startsWith(prefix) && queue.length > 0) {
        const next = queue.shift()!;
        return send(next.status, next.body, next.headers);
      }
    }

    if (request.headers.authorization !== `Bearer ${this.validToken}`) {
      return send(403, { error: { code: 'forbidden', message: `Not authorized: invalid token ${request.headers.authorization ?? ''}` } });
    }

    const route = /^\/(v\d+)\/(.*)$/.exec(url.pathname);
    const parts = (route?.[2] ?? '').split('/').map(decodeURIComponent);

    if (method === 'GET' && url.pathname === '/v2/user') return send(200, { user: { id: 'usr_1', ...(this.plan ? { billing: { plan: this.plan } } : {}) } });
    if (method === 'GET' && parts[0] === 'teams' && parts.length === 2) return send(200, { id: parts[1], billing: { plan: this.plan } });

    if (parts[0] === 'projects' && parts[2] === 'domains') {
      if (parts[1] !== this.projectId) return send(404, { error: { code: 'not_found', message: 'Project not found' } });
      const hostname = parts[3];
      if (method === 'POST' && route![1] === 'v10' && !hostname) {
        const name = String((JSON.parse(raw) as { name?: string }).name ?? '');
        if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(name)) return send(400, { error: { code: 'invalid_domain', message: 'The domain is not valid' } });
        if (this.domains.has(name)) return send(409, { error: { code: 'domain_already_in_use', message: 'The domain is already assigned to a project on this account' } });
        const challenge = this.foreignHostnames.has(name);
        this.domains.set(name, { verified: !challenge, challenge });
        return send(200, this.describe(name));
      }
      if (method === 'GET' && hostname && parts.length === 4) {
        return this.domains.has(hostname) ? send(200, this.describe(hostname)) : send(404, { error: { code: 'not_found', message: 'Domain not found' } });
      }
      if (method === 'POST' && hostname && parts[4] === 'verify') {
        const domain = this.domains.get(hostname);
        if (!domain) return send(404, { error: { code: 'not_found', message: 'Domain not found' } });
        if (!domain.verified && this.txtPublished.has(hostname)) domain.verified = true;
        if (!domain.verified) return send(400, { error: { code: 'missing_txt_record', message: `No TXT record for ${hostname}` } });
        return send(200, this.describe(hostname));
      }
      if (method === 'DELETE' && hostname) {
        return this.domains.delete(hostname) ? send(200, {}) : send(404, { error: { code: 'not_found', message: 'Domain not found' } });
      }
      if (method === 'GET' && !hostname) return send(200, { domains: [...this.domains.keys()].map((name) => this.describe(name)), pagination: { count: this.domains.size, next: null, prev: null } });
    }
    if (method === 'GET' && parts[0] === 'projects' && parts.length === 2) {
      return parts[1] === this.projectId ? send(200, { id: this.projectId, name: 'storefront' }) : send(404, { error: { code: 'not_found', message: 'Project not found' } });
    }
    if (method === 'GET' && parts[0] === 'domains' && parts[2] === 'config') {
      const hostname = parts[1]!;
      return send(200, {
        acceptedChallenges: ['http-01'],
        configuredBy: this.dnsConfigured.has(hostname) ? 'CNAME' : null,
        misconfigured: !this.dnsConfigured.has(hostname),
        recommendedCNAME: [{ rank: 1, value: 'cname.vercel-dns.com.' }, { rank: 2, value: 'alt.vercel-dns.com.' }],
        recommendedIPv4: [{ rank: 1, value: ['76.76.21.21'] }],
      });
    }
    return send(404, { error: { code: 'not_found', message: 'Unknown route' } });
  }

  private describe(hostname: string) {
    const domain = this.domains.get(hostname)!;
    const labels = hostname.split('.');
    // Vercel knows the public suffix list; the fake only knows the one the tests use
    const apex = labels.slice(/\.com\.br$/.test(hostname) ? -3 : -2).join('.');
    return {
      name: hostname,
      apexName: apex,
      projectId: this.projectId,
      verified: domain.verified,
      ...(domain.verified ? {} : { verification: [{ type: 'TXT', domain: `_vercel.${apex}`, value: `vc-domain-verify=${hostname},abc123`, reason: 'pending_domain_verification' }] }),
    };
  }
}
