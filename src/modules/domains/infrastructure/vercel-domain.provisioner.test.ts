import assert from 'node:assert/strict';
import { after, afterEach, before, describe, it } from 'node:test';
import { GatewayError, RateLimitedError } from '../../../shared/domain/errors';
import { FakeVercel } from './testing/fake-vercel';
import { VercelDomainProvisioner } from './vercel-domain.provisioner';

describe('VercelDomainProvisioner (against a fake Vercel server)', () => {
  const vercel = new FakeVercel();
  let baseUrl = '';
  const logs: string[] = [];
  const build = (overrides: Partial<ConstructorParameters<typeof VercelDomainProvisioner>[0]> = {}) =>
    new VercelDomainProvisioner({ apiToken: vercel.validToken, projectId: vercel.projectId, teamId: 'team_abc', apiUrl: baseUrl, log: (line) => logs.push(line), ...overrides });

  before(async () => {
    baseUrl = await vercel.start();
  });
  after(() => vercel.stop());
  afterEach(() => {
    vercel.requests.length = 0;
    vercel.domains.clear();
    vercel.dnsConfigured.clear();
    vercel.foreignHostnames.clear();
    vercel.txtPublished.clear();
    vercel.script.clear();
    logs.length = 0;
  });

  it('adds a subdomain with bearer auth and the team id, and asks for the CNAME Vercel recommends', async () => {
    const result = await build().register('loja.cliente.com.br');

    const [add, config] = vercel.requests;
    assert.equal(add!.method, 'POST');
    assert.equal(add!.path, '/v10/projects/prj_store/domains');
    assert.equal(add!.authorization, `Bearer ${vercel.validToken}`);
    assert.equal(add!.query.teamId, 'team_abc');
    assert.deepEqual(add!.body, { name: 'loja.cliente.com.br' });
    assert.equal(config!.path, '/v6/domains/loja.cliente.com.br/config');
    assert.equal(config!.query.projectIdOrName, 'prj_store');
    assert.equal(config!.query.teamId, 'team_abc');

    assert.equal(result.status, 'pending');
    assert.equal(result.providerId, 'loja.cliente.com.br');
    assert.match(result.statusReason ?? '', /does not point/);
    assert.deepEqual(result.dnsInstructions, [{ type: 'CNAME', host: 'loja.cliente.com.br', value: 'cname.vercel-dns.com', purpose: 'Points the subdomain to your store' }]);
  });

  it('becomes active only when it is verified and Vercel no longer reports it misconfigured', async () => {
    const provisioner = build();
    await provisioner.register('loja.cliente.com.br');
    const pending = await provisioner.check({ hostname: 'loja.cliente.com.br', providerId: 'loja.cliente.com.br' });
    assert.equal(pending.status, 'pending');

    vercel.dnsConfigured.add('loja.cliente.com.br');
    const active = await provisioner.check({ hostname: 'loja.cliente.com.br', providerId: 'loja.cliente.com.br' });
    assert.equal(active.status, 'active');
    assert.equal(active.statusReason, null);
    assert.equal(active.dnsInstructions[0]!.type, 'CNAME', 'the instructions stay available once active');
  });

  it('asks for A records on an apex domain', async () => {
    const result = await build().register('cliente.com.br');
    assert.deepEqual(result.dnsInstructions, [{ type: 'A', host: 'cliente.com.br', value: '76.76.21.21', purpose: 'Points the root domain to your store' }]);
  });

  it('is idempotent: adding a hostname that is already in our project returns its current state', async () => {
    const provisioner = build();
    const first = await provisioner.register('loja.cliente.com.br');
    vercel.dnsConfigured.add('loja.cliente.com.br');
    const second = await provisioner.register('loja.cliente.com.br');
    assert.equal(first.status, 'pending');
    assert.equal(second.status, 'active');
    assert.deepEqual(vercel.requests.filter((request) => request.method === 'POST').length, 2);
    assert.ok(vercel.requests.some((request) => request.method === 'GET' && request.path === '/v9/projects/prj_store/domains/loja.cliente.com.br'));
  });

  it('surfaces the TXT ownership challenge for a hostname held by another Vercel account, and verifies it once published', async () => {
    vercel.foreignHostnames.add('loja.cliente.com.br');
    const provisioner = build();
    const registered = await provisioner.register('loja.cliente.com.br');
    assert.equal(registered.status, 'pending');
    assert.match(registered.statusReason ?? '', /Ownership verification required/);
    assert.deepEqual(registered.dnsInstructions[0], {
      type: 'TXT',
      host: '_vercel.cliente.com.br',
      value: 'vc-domain-verify=loja.cliente.com.br,abc123',
      purpose: registered.dnsInstructions[0]!.purpose,
    });
    assert.equal(registered.dnsInstructions[1]!.type, 'CNAME');

    const stillMissing = await provisioner.check({ hostname: 'loja.cliente.com.br', providerId: null });
    assert.equal(stillMissing.status, 'pending');
    assert.match(stillMissing.statusReason ?? '', /TXT record was not found yet/);
    assert.equal(stillMissing.dnsInstructions[0]!.type, 'TXT', 'the challenge is shown again while it is unmet');
    assert.ok(vercel.requests.some((request) => request.path.endsWith('/verify')));

    vercel.txtPublished.add('loja.cliente.com.br');
    const verifiedButNoDns = await provisioner.check({ hostname: 'loja.cliente.com.br', providerId: null });
    assert.equal(verifiedButNoDns.status, 'pending');
    assert.ok(verifiedButNoDns.dnsInstructions.every((record) => record.type !== 'TXT'));

    vercel.dnsConfigured.add('loja.cliente.com.br');
    assert.equal((await provisioner.check({ hostname: 'loja.cliente.com.br', providerId: null })).status, 'active');
  });

  it('re-adds a hostname that Vercel no longer has when it is checked', async () => {
    const result = await build().check({ hostname: 'loja.cliente.com.br', providerId: 'loja.cliente.com.br' });
    assert.equal(result.status, 'pending');
    assert.ok(vercel.domains.has('loja.cliente.com.br'));
  });

  it('marks the domain failed (not an exception) when Vercel refuses it, with a fixed sanitized message', async () => {
    const invalid = await build().register('not a domain');
    assert.equal(invalid.status, 'failed');
    assert.deepEqual(invalid.dnsInstructions, []);
    assert.match(invalid.statusReason ?? '', /not a valid domain name/);

    // Held by another project we cannot read back: 409 on add, 404 on get
    vercel.script.set('POST /v10/projects', [{ status: 409, body: { error: { code: 'domain_already_in_use', message: 'secret-looking detail from Vercel' } } }]);
    const conflict = await build().register('ocupado.cliente.com.br');
    assert.equal(conflict.status, 'failed');
    assert.match(conflict.statusReason ?? '', /already assigned to another Vercel project/);
    assert.ok(!(conflict.statusReason ?? '').includes('secret-looking'), 'raw Vercel messages are never echoed');
  });

  it('turns a rate limit into a retriable error carrying the wait time', async () => {
    vercel.script.set('POST /v10/projects', [{ status: 429, body: { error: { code: 'too_many_requests', message: 'slow down' } }, headers: { 'retry-after': '120' } }]);
    await assert.rejects(build().register('loja.cliente.com.br'), (error: unknown) => error instanceof RateLimitedError && error.retryAfterSeconds === 120 && /try again later/.test(error.message));

    const resetAt = Math.floor(Date.now() / 1000) + 90;
    vercel.script.set('POST /v10/projects', [{ status: 429, headers: { 'x-ratelimit-reset': String(resetAt) } }]);
    await assert.rejects(build({ now: () => Date.now() }).register('outra.cliente.com.br'), (error: unknown) => error instanceof RateLimitedError && error.retryAfterSeconds >= 89 && error.retryAfterSeconds <= 91);

    vercel.script.set('POST /v10/projects', [{ status: 429 }]);
    await assert.rejects(build().register('terceira.cliente.com.br'), (error: unknown) => error instanceof RateLimitedError && error.retryAfterSeconds === 60);
  });

  it('removes idempotently: 404 and 200 both mean removed, other errors are raised', async () => {
    const provisioner = build();
    await provisioner.register('loja.cliente.com.br');
    assert.equal(await provisioner.remove({ hostname: 'loja.cliente.com.br' }), 'removed');
    assert.equal(vercel.domains.size, 0);
    assert.equal(await provisioner.remove({ hostname: 'loja.cliente.com.br' }), 'removed', 'already gone');
    const last = vercel.requests.at(-1)!;
    assert.equal(last.method, 'DELETE');
    assert.equal(last.path, '/v9/projects/prj_store/domains/loja.cliente.com.br');

    vercel.script.set('DELETE /v9/projects', [{ status: 500, body: { raw: 'upstream exploded' } }]);
    await assert.rejects(provisioner.remove({ hostname: 'loja.cliente.com.br' }), (error: unknown) => error instanceof GatewayError && /HTTP 500/.test(error.message) && !/exploded/.test(error.message));
  });

  it('never leaks the token: not in errors, not in logs, even when Vercel or the network echoes it', async () => {
    const token = 'vercel_wrong_token_0123456789';
    const wrong = build({ apiToken: token });
    await assert.rejects(wrong.register('loja.cliente.com.br'), (error: unknown) => error instanceof GatewayError && !(error as Error).message.includes(token) && /rejected the platform credentials/.test((error as Error).message));
    assert.ok(logs.length > 0, 'the failure is logged');
    assert.ok(logs.every((line) => !line.includes(token)), logs.join('\n'));

    const echoing = build({
      apiToken: token,
      fetch: (() => Promise.reject(new Error(`connect ECONNREFUSED while sending Bearer ${token}`))) as unknown as typeof fetch,
    });
    await assert.rejects(echoing.check({ hostname: 'loja.cliente.com.br', providerId: null }), (error: unknown) => error instanceof GatewayError && !(error as Error).message.includes(token));
    assert.ok(logs.every((line) => !line.includes(token)));

    const leaky = build({ apiToken: token, log: (line) => logs.push(line) });
    (leaky as unknown as { log: (message: string) => void }).log(`oops ${token}`);
    assert.ok(logs.every((line) => !line.includes(token)), 'the logger itself masks the token');
  });

  it('turns a timeout into a clear retriable gateway error', async () => {
    const hanging = build({
      timeoutMs: 20,
      fetch: ((_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => init.signal!.addEventListener('abort', () => reject(new DOMException('timed out', 'TimeoutError'))))) as unknown as typeof fetch,
    });
    await assert.rejects(hanging.register('loja.cliente.com.br'), (error: unknown) => error instanceof GatewayError && /did not answer in time/.test((error as Error).message));
  });

  it('keeps the ownership challenge even if the recommendations endpoint is down', async () => {
    vercel.foreignHostnames.add('loja.cliente.com.br');
    vercel.script.set('GET /v6/domains', [{ status: 500 }]);
    const result = await build().register('loja.cliente.com.br');
    assert.equal(result.status, 'pending');
    assert.equal(result.dnsInstructions[0]!.type, 'TXT');
    assert.equal(result.dnsInstructions[1]!.value, 'cname.vercel-dns.com', 'documented default when Vercel recommends nothing');
  });
});
