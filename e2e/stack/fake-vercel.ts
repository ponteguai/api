// Fake of the Vercel REST endpoints the API's domain adapter uses (add / get / verify / remove project domain, domain
// configuration, user, project). The API reaches it through VERCEL_API_URL.
//   node --import tsx stack/fake-vercel.ts <port> <token> <projectId>
// Adapted from the fake the API repository's adapter tests use (not imported: the repositories are independent).
// Specs steer it over HTTP:
//   POST /__dns     {hostname, configured?}  DNS of the hostname points (or stops pointing) at Vercel; default `true`
//   POST /__foreign {hostname}               the hostname is held by another Vercel account: adding it needs the TXT challenge
//   POST /__txt     {hostname}               the tenant published the TXT challenge
//   POST /__script  {method, hostname, pathIncludes?, responses: [{status, body?, headers?}]}
//                                            the next requests of that method about that hostname get these answers, in order
//   GET  /__requests?hostname=&method=       what the API sent (path, query, body, authorization)
//   GET  /__domains, POST /__reset
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

const port = Number(process.argv[2] ?? 3310);
const validToken = process.argv[3] ?? 'vercel_e2e_not_a_real_token';
const projectId = process.argv[4] ?? 'prj_e2e_storefront';

interface Recorded {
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

interface ScriptRule {
  method: string;
  hostname: string;
  pathIncludes?: string;
  responses: Scripted[];
}

interface FakeDomain {
  verified: boolean;
  /** Needs a TXT challenge (the hostname is in use on another Vercel account). */
  challenge: boolean;
}

const requests: Recorded[] = [];
const domains = new Map<string, FakeDomain>();
const dnsConfigured = new Set<string>();
const foreignHostnames = new Set<string>();
const txtPublished = new Set<string>();
let scripts: ScriptRule[] = [];

const readBody = async (request: IncomingMessage): Promise<string> => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
};

const parse = (raw: string): unknown => {
  try {
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
};

const describe = (hostname: string) => {
  const domain = domains.get(hostname)!;
  // Vercel knows the public suffix list; the fake only knows `.com.br`
  const apex = hostname.split('.').slice(/\.com\.br$/.test(hostname) ? -3 : -2).join('.');
  return {
    name: hostname,
    apexName: apex,
    projectId,
    verified: domain.verified,
    ...(domain.verified ? {} : { verification: [{ type: 'TXT', domain: `_vercel.${apex}`, value: `vc-domain-verify=${hostname},e2e`, reason: 'pending_domain_verification' }] }),
  };
};

async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const url = new URL(request.url ?? '/', 'http://localhost');
  const method = request.method ?? 'GET';
  const raw = await readBody(request);
  const body = parse(raw) as Record<string, unknown> | null;
  const send = (status: number, payload?: unknown, headers: Record<string, string> = {}) => {
    response.writeHead(status, { 'content-type': 'application/json', ...headers });
    response.end(payload === undefined ? '' : JSON.stringify(payload));
  };

  if (url.pathname.startsWith('/__') || url.pathname === '/health') {
    const hostname = typeof body?.hostname === 'string' ? body.hostname : '';
    if (url.pathname === '/health') return send(200, { ok: true });
    if (method === 'GET' && url.pathname === '/__domains') return send(200, [...domains].map(([name, domain]) => ({ name, ...domain, dnsConfigured: dnsConfigured.has(name) })));
    if (method === 'GET' && url.pathname === '/__requests') {
      const wanted = url.searchParams.get('hostname');
      const wantedMethod = url.searchParams.get('method');
      return send(
        200,
        requests.filter((entry) => (!wanted || entry.path.includes(encodeURIComponent(wanted)) || (entry.body as { name?: string } | null)?.name === wanted) && (!wantedMethod || entry.method === wantedMethod)),
      );
    }
    if (method === 'POST' && url.pathname === '/__reset') {
      requests.length = 0;
      domains.clear();
      dnsConfigured.clear();
      foreignHostnames.clear();
      txtPublished.clear();
      scripts = [];
      return send(200, { ok: true });
    }
    if (method === 'POST' && url.pathname === '/__dns') {
      if (body?.configured === false) dnsConfigured.delete(hostname);
      else dnsConfigured.add(hostname);
      return send(200, { hostname, configured: dnsConfigured.has(hostname) });
    }
    if (method === 'POST' && url.pathname === '/__foreign') {
      foreignHostnames.add(hostname);
      return send(200, { hostname });
    }
    if (method === 'POST' && url.pathname === '/__txt') {
      txtPublished.add(hostname);
      return send(200, { hostname });
    }
    if (method === 'POST' && url.pathname === '/__script') {
      scripts.push({ method: String(body?.method ?? 'GET'), hostname, pathIncludes: typeof body?.pathIncludes === 'string' ? body.pathIncludes : undefined, responses: (body?.responses as Scripted[]) ?? [] });
      return send(200, { ok: true });
    }
    return send(404, { message: 'not found' });
  }

  requests.push({ method, path: url.pathname, query: Object.fromEntries(url.searchParams), authorization: request.headers.authorization, body });

  for (const rule of scripts) {
    const about = url.pathname.includes(encodeURIComponent(rule.hostname)) || body?.name === rule.hostname;
    if (rule.method === method && about && url.pathname.includes(rule.pathIncludes ?? '') && rule.responses.length > 0) {
      const next = rule.responses.shift()!;
      return send(next.status, next.body, next.headers);
    }
  }

  if (request.headers.authorization !== `Bearer ${validToken}`) {
    return send(403, { error: { code: 'forbidden', message: 'Not authorized: invalid token' } });
  }

  const route = /^\/(v\d+)\/(.*)$/.exec(url.pathname);
  const parts = (route?.[2] ?? '').split('/').map(decodeURIComponent);

  if (method === 'GET' && url.pathname === '/v2/user') return send(200, { user: { id: 'usr_e2e', billing: { plan: 'pro' } } });

  if (parts[0] === 'projects' && parts[2] === 'domains') {
    if (parts[1] !== projectId) return send(404, { error: { code: 'not_found', message: 'Project not found' } });
    const hostname = parts[3];
    if (method === 'POST' && route![1] === 'v10' && !hostname) {
      const name = String(body?.name ?? '');
      if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(name)) return send(400, { error: { code: 'invalid_domain', message: 'The domain is not valid' } });
      if (domains.has(name)) return send(409, { error: { code: 'domain_already_in_use', message: 'The domain is already assigned to a project on this account' } });
      const challenge = foreignHostnames.has(name);
      domains.set(name, { verified: !challenge, challenge });
      return send(200, describe(name));
    }
    if (method === 'GET' && hostname && parts.length === 4) {
      return domains.has(hostname) ? send(200, describe(hostname)) : send(404, { error: { code: 'not_found', message: 'Domain not found' } });
    }
    if (method === 'POST' && hostname && parts[4] === 'verify') {
      const domain = domains.get(hostname);
      if (!domain) return send(404, { error: { code: 'not_found', message: 'Domain not found' } });
      if (!domain.verified && txtPublished.has(hostname)) domain.verified = true;
      if (!domain.verified) return send(400, { error: { code: 'missing_txt_record', message: `No TXT record for ${hostname}` } });
      return send(200, describe(hostname));
    }
    if (method === 'DELETE' && hostname) {
      return domains.delete(hostname) ? send(200, {}) : send(404, { error: { code: 'not_found', message: 'Domain not found' } });
    }
  }
  if (method === 'GET' && parts[0] === 'projects' && parts.length === 2) {
    return parts[1] === projectId ? send(200, { id: projectId, name: 'storefront' }) : send(404, { error: { code: 'not_found', message: 'Project not found' } });
  }
  if (method === 'GET' && parts[0] === 'domains' && parts[2] === 'config') {
    const hostname = parts[1]!;
    return send(200, {
      acceptedChallenges: ['http-01'],
      configuredBy: dnsConfigured.has(hostname) ? 'CNAME' : null,
      misconfigured: !dnsConfigured.has(hostname),
      recommendedCNAME: [{ rank: 1, value: 'cname.vercel-dns.com.' }, { rank: 2, value: 'alt.vercel-dns.com.' }],
      recommendedIPv4: [{ rank: 1, value: ['76.76.21.21'] }],
    });
  }
  return send(404, { error: { code: 'not_found', message: 'Unknown route' } });
}

createServer((request, response) => {
  handle(request, response).catch(() => {
    if (!response.headersSent) response.writeHead(500);
    response.end();
  });
}).listen(port, () => console.log(`fake Vercel on ${port}`));
