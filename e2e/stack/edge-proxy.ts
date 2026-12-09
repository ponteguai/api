// The "edge" in front of the API for everything the storefront does (server rendering and the buyer's browser).
//   node --import tsx stack/edge-proxy.ts <port> <apiUrl>
// The API throttles public endpoints per client IP (120 reads / 10 checkouts per minute) and trusts one proxy hop
// (TRUST_PROXY_HOPS=1), like in production behind Caddy. All e2e traffic comes from one machine, so this proxy gives each
// request its own address, or the one in `x-e2e-client-ip`, which lets a spec exercise the real limit with a fixed "client".
import { createServer, request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import { randomClientIp } from '../lib/api.js';

const port = Number(process.argv[2] ?? 3306);
const target = new URL(process.argv[3] ?? 'http://localhost:3301');

createServer((incoming, outgoing) => {
  const headers: IncomingHttpHeaders = { ...incoming.headers, host: target.host };
  const fixed = incoming.headers['x-e2e-client-ip'];
  delete headers['x-e2e-client-ip'];
  headers['x-forwarded-for'] = typeof fixed === 'string' && fixed ? fixed : randomClientIp();

  const upstream = httpRequest({ hostname: target.hostname, port: target.port, path: incoming.url, method: incoming.method, headers }, (reply) => {
    outgoing.writeHead(reply.statusCode ?? 502, reply.headers);
    reply.pipe(outgoing);
  });
  upstream.on('error', () => {
    if (!outgoing.headersSent) outgoing.writeHead(502, { 'content-type': 'application/json' });
    outgoing.end(JSON.stringify({ error: { code: 'bad_gateway', message: 'API unreachable' } }));
  });
  incoming.pipe(upstream);
}).listen(port, () => console.log(`e2e edge on ${port} -> ${target.origin}`));
