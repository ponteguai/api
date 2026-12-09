import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { GatewayError } from '../../../shared/domain/errors';
import { LocalStorage } from './local-storage';
import { SupabaseStorage } from './supabase-storage';

const TENANT = '3f2c1d0e-8a7b-4c6d-9e5f-0a1b2c3d4e5f';
const STORE = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const KEY = `${TENANT}/${STORE}/product/11111111-2222-4333-8444-555555555555.png`;
const SERVICE_KEY = 'service-role-key-service-role-key-1234567890';

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
}

function fakeFetch(respond: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const call: Call = { url, method: init?.method ?? 'GET', headers: (init?.headers ?? {}) as Record<string, string>, body: init?.body as string | undefined };
    calls.push(call);
    return respond(call);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const storage = (fetchImpl: typeof fetch, extra: { publicBaseUrl?: string } = {}) =>
  new SupabaseStorage({ supabaseUrl: 'https://abc.supabase.co/', serviceRoleKey: SERVICE_KEY, bucket: 'ponteguai-public', fetch: fetchImpl, now: () => new Date('2026-01-01T00:00:00Z'), ...extra });

describe('SupabaseStorage', () => {
  it('asks Supabase for a signed upload URL with the service key and returns the PUT ticket', async () => {
    const { fetchImpl, calls } = fakeFetch(() => json({ url: `/object/upload/sign/ponteguai-public/${KEY}?token=jwt.token.here` }));
    const ticket = await storage(fetchImpl).createSignedUpload({ key: KEY, contentType: 'image/png', maxBytes: 1000 });

    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.method, 'POST');
    assert.equal(calls[0]!.url, `https://abc.supabase.co/storage/v1/object/upload/sign/ponteguai-public/${KEY}`);
    assert.equal(calls[0]!.headers.apikey, SERVICE_KEY);
    assert.equal(calls[0]!.headers.Authorization, `Bearer ${SERVICE_KEY}`);
    assert.equal(ticket.method, 'PUT');
    assert.equal(ticket.uploadUrl, `https://abc.supabase.co/storage/v1/object/upload/sign/ponteguai-public/${KEY}?token=jwt.token.here`);
    assert.equal(ticket.headers['Content-Type'], 'image/png');
    assert.deepEqual(ticket.headers, { 'Content-Type': 'image/png', 'Cache-Control': 'max-age=31536000' }, 'exactly what the browser must send: raw body, type, long cache; no x-upsert (default is no overwrite)');
    assert.ok(!('x-upsert' in ticket.headers), 'an upload can never overwrite another object');
    assert.equal(ticket.expiresAt.toISOString(), '2026-01-01T02:00:00.000Z');
    assert.ok(!JSON.stringify(ticket).includes(SERVICE_KEY), 'the service key never reaches the browser');
  });

  it('builds public URLs under the bucket (or under a CDN base) and recognizes them again', () => {
    const own = storage(fakeFetch(() => json({})).fetchImpl);
    assert.equal(own.publicUrl(KEY), `https://abc.supabase.co/storage/v1/object/public/ponteguai-public/${KEY}`);
    assert.equal(own.keyFromPublicUrl(own.publicUrl(KEY)), KEY);
    assert.equal(own.keyFromPublicUrl('https://abc.supabase.co/storage/v1/object/public/another-bucket/x.png'), null);

    const cdn = storage(fakeFetch(() => json({})).fetchImpl, { publicBaseUrl: 'https://img.loja.com/' });
    assert.equal(cdn.publicUrl(KEY), `https://img.loja.com/${KEY}`);
    assert.equal(cdn.keyFromPublicUrl(`https://img.loja.com/${KEY}`), KEY);
  });

  it('maps provider failures to a GatewayError that carries no secrets or provider text', async () => {
    const refused = storage(fakeFetch(() => json({ message: `invalid key ${SERVICE_KEY}` }, 403)).fetchImpl);
    await assert.rejects(refused.createSignedUpload({ key: KEY, contentType: 'image/png', maxBytes: 1 }), (error: Error) => {
      assert.ok(error instanceof GatewayError);
      assert.ok(!error.message.includes(SERVICE_KEY));
      return true;
    });
    const garbage = storage(fakeFetch(() => json({ url: 'https://evil.example.com/steal' })).fetchImpl);
    await assert.rejects(garbage.createSignedUpload({ key: KEY, contentType: 'image/png', maxBytes: 1 }), GatewayError);
    const down = storage(() => Promise.reject(new Error(`connect ECONNREFUSED ${SERVICE_KEY}`)));
    await assert.rejects(down.exists(KEY), (error: Error) => error instanceof GatewayError && !error.message.includes(SERVICE_KEY));
  });

  it('exists(): 200 is true, 400/404 are false, anything else is an error', async () => {
    for (const [status, expected] of [[200, true], [400, false], [404, false]] as const) {
      const { fetchImpl, calls } = fakeFetch(() => new Response(null, { status }));
      assert.equal(await storage(fetchImpl).exists(KEY), expected);
      assert.equal(calls[0]!.method, 'HEAD');
      assert.equal(calls[0]!.url, `https://abc.supabase.co/storage/v1/object/ponteguai-public/${KEY}`);
    }
    await assert.rejects(storage(fakeFetch(() => new Response(null, { status: 500 })).fetchImpl).exists(KEY), GatewayError);
  });

  it('delete(): tolerates a missing object, fails on provider errors', async () => {
    const ok = fakeFetch(() => new Response(null, { status: 404 }));
    await storage(ok.fetchImpl).delete(KEY);
    assert.equal(ok.calls[0]!.method, 'DELETE');
    await assert.rejects(storage(fakeFetch(() => new Response(null, { status: 500 })).fetchImpl).delete(KEY), GatewayError);
  });
});

describe('LocalStorage', () => {
  const dirs: string[] = [];
  after(async () => {
    for (const dir of dirs) await rm(dir, { recursive: true, force: true });
  });

  async function make(now = () => new Date('2026-01-01T00:00:00Z')) {
    const directory = await mkdtemp(path.join(process.cwd(), '.test-uploads-'));
    dirs.push(directory);
    return new LocalStorage({ directory, publicBaseUrl: 'http://localhost:3001/v1/dev-uploads', secret: Buffer.alloc(32, 7), now });
  }

  async function grantOf(local: LocalStorage, key = KEY, contentType = 'image/png', maxBytes = 1000) {
    const ticket = await local.createSignedUpload({ key, contentType, maxBytes });
    const url = new URL(ticket.uploadUrl);
    return { ticket, grant: { key, contentType, maxBytes, expires: Number(url.searchParams.get('expires')), signature: url.searchParams.get('sig')! } };
  }

  it('signs upload grants that verify only for the exact key, type, size and time', async () => {
    const local = await make();
    const { ticket, grant } = await grantOf(local);
    assert.equal(ticket.method, 'PUT');
    assert.ok(ticket.uploadUrl.startsWith(`http://localhost:3001/v1/dev-uploads/${KEY}?`));
    assert.ok(local.verifyGrant(grant));
    assert.ok(!local.verifyGrant({ ...grant, contentType: 'image/jpeg' }));
    assert.ok(!local.verifyGrant({ ...grant, maxBytes: 999_999 }));
    assert.ok(!local.verifyGrant({ ...grant, key: KEY.replace('product', 'logo') }));
    assert.ok(!local.verifyGrant({ ...grant, signature: 'ab'.repeat(32) }));
    assert.ok(!local.verifyGrant({ ...grant, signature: 'zz' }));
    const later = await make(() => new Date('2026-01-01T00:11:00Z'));
    assert.ok(!later.verifyGrant(grant), 'a grant expires after ten minutes (and a different secret never verifies)');
  });

  it('stores, finds, serves and deletes files, refusing keys of any other shape', async () => {
    const local = await make();
    assert.equal(await local.exists(KEY), false);
    await local.write(KEY, Buffer.from('bytes'));
    assert.equal(await local.exists(KEY), true);
    assert.deepEqual(await local.read(KEY), { bytes: Buffer.from('bytes'), contentType: 'image/png' });
    assert.equal(local.keyFromPublicUrl(local.publicUrl(KEY)), KEY);
    await local.delete(KEY);
    assert.equal(await local.exists(KEY), false);

    for (const bad of ['../../etc/passwd', `${TENANT}/${STORE}/product/../../x.png`, '/abs/path.png']) {
      await assert.rejects(local.write(bad, Buffer.from('x')));
      assert.equal(await local.exists(bad), false);
      assert.equal(await local.read(bad), null);
    }
  });
});
