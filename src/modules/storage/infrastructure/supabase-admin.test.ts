import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, describe, it } from 'node:test';
import { parseArguments as parseSetup } from '../../../cli/storage-setup';
import { parseArguments as parseSweep } from '../../../cli/storage-sweep';
import { GatewayError } from '../../../shared/domain/errors';
import { desiredBucket, planBucket, setupBucket, sweepStorage } from '../application/storage-maintenance';
import { SupabaseStorageAdmin } from './supabase-admin';
import { SupabaseStorage } from './supabase-storage';

const KEY = 'service-role-key-service-role-key-1234567890';
const TENANT = '3f2c1d0e-8a7b-4c6d-9e5f-0a1b2c3d4e5f';
const STORE = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const key = (n: number, purpose = 'product') => `${TENANT}/${STORE}/${purpose}/${String(n).padStart(8, '0')}-2222-4333-8444-555555555555.png`;
const OLD = '2026-01-01T00:00:00.000Z';
const NEW = '2026-01-10T00:00:00.000Z';

interface Seen {
  method: string;
  url: string;
  auth: string | undefined;
  body: unknown;
}

/** A stand-in for the parts of Supabase Storage the maintenance jobs use. */
class FakeSupabase {
  buckets = new Map<string, { public: boolean; file_size_limit: number | null; allowed_mime_types: string[] | null }>();
  objects = new Map<string, { created_at: string; size: number }>();
  seen: Seen[] = [];
  failList = false;
  private server!: Server;
  url = '';

  async start() {
    this.server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        const body: unknown = raw ? JSON.parse(raw) : undefined;
        this.seen.push({ method: request.method ?? '', url: request.url ?? '', auth: request.headers.authorization, body });
        this.route(request, body, (status, payload) => {
          response.writeHead(status, { 'content-type': 'application/json' });
          response.end(JSON.stringify(payload));
        });
      });
    });
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }
  stop() {
    return new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private route(request: IncomingMessage, body: unknown, send: (status: number, payload: unknown) => void) {
    const url = request.url ?? '';
    const bucketMatch = /^\/storage\/v1\/bucket\/([^/]+)$/.exec(url);
    if (bucketMatch && request.method === 'GET') {
      const bucket = this.buckets.get(bucketMatch[1]!);
      return bucket ? send(200, { id: bucketMatch[1], name: bucketMatch[1], ...bucket }) : send(404, { message: 'not found' });
    }
    if (url === '/storage/v1/bucket' && request.method === 'POST') {
      const { id, ...spec } = body as { id: string; name: string; public: boolean; file_size_limit: number; allowed_mime_types: string[] };
      this.buckets.set(id, { public: spec.public, file_size_limit: spec.file_size_limit, allowed_mime_types: spec.allowed_mime_types });
      return send(200, { name: id });
    }
    if (bucketMatch && request.method === 'PUT') {
      this.buckets.set(bucketMatch[1]!, body as { public: boolean; file_size_limit: number; allowed_mime_types: string[] });
      return send(200, { message: 'ok' });
    }
    const list = /^\/storage\/v1\/object\/list\/([^/]+)$/.exec(url);
    if (list && request.method === 'POST') {
      if (this.failList) return send(500, { message: 'boom' });
      const { prefix, limit, offset } = body as { prefix: string; limit: number; offset: number };
      const base = prefix ? `${prefix}/` : '';
      const level = new Map<string, { folder: boolean; object?: { created_at: string; size: number } }>();
      for (const [path, object] of this.objects) {
        if (!path.startsWith(base)) continue;
        const rest = path.slice(base.length);
        const [head, ...tail] = rest.split('/');
        if (tail.length > 0) level.set(head!, { folder: true });
        else level.set(head!, { folder: false, object });
      }
      const entries = [...level.entries()].sort(([a], [b]) => a.localeCompare(b)).slice(offset, offset + limit);
      return send(200, entries.map(([name, entry]) => (entry.folder ? { name, id: null } : { name, id: `id-${name}`, created_at: entry.object!.created_at, metadata: { size: entry.object!.size } })));
    }
    if (/^\/storage\/v1\/object\/[^/]+$/.test(url) && request.method === 'DELETE') {
      const removed = (body as { prefixes: string[] }).prefixes.filter((path) => this.objects.delete(path));
      return send(200, removed.map((name) => ({ name })));
    }
    send(404, { message: `unexpected ${request.method} ${url}` });
  }
}

describe('Supabase Storage maintenance', () => {
  const fake = new FakeSupabase();
  let admin: SupabaseStorageAdmin;
  before(async () => {
    await fake.start();
    admin = new SupabaseStorageAdmin({ supabaseUrl: fake.url, serviceRoleKey: KEY, pageSize: 2 });
  });
  after(() => fake.stop());
  beforeEach(() => {
    fake.buckets.clear();
    fake.objects.clear();
    fake.seen = [];
    fake.failList = false;
  });

  describe('bucket setup', () => {
    it('creates a public, size-capped, image-only bucket, then leaves it alone (idempotent)', async () => {
      const first = await setupBucket(admin, 'ponteguai-public', 5_242_880, false);
      assert.deepEqual([first.action, first.applied], ['create', true]);
      assert.deepEqual(fake.buckets.get('ponteguai-public'), { public: true, file_size_limit: 5_242_880, allowed_mime_types: ['image/jpeg', 'image/png', 'image/webp', 'image/avif'] });
      assert.ok(fake.seen.every((call) => call.auth === `Bearer ${KEY}`), 'authenticated with the service role key');
      const second = await setupBucket(admin, 'ponteguai-public', 5_242_880, false);
      assert.deepEqual([second.action, second.applied], ['none', false]);
      assert.equal(fake.seen.filter((call) => call.method !== 'GET').length, 1, 'no second write');
    });

    it('updates a bucket that drifted (private, no limits, svg allowed) and says what it changes', async () => {
      fake.buckets.set('ponteguai-public', { public: false, file_size_limit: null, allowed_mime_types: ['image/svg+xml'] });
      const plan = planBucket(await admin.getBucket('ponteguai-public'), desiredBucket(1_000_000));
      assert.equal(plan.action, 'update');
      assert.equal(plan.changes.length, 3);
      const result = await setupBucket(admin, 'ponteguai-public', 1_000_000, false);
      assert.equal(result.applied, true);
      assert.deepEqual(fake.buckets.get('ponteguai-public'), { public: true, file_size_limit: 1_000_000, allowed_mime_types: ['image/jpeg', 'image/png', 'image/webp', 'image/avif'] });
    });

    it('--dry-run writes nothing', async () => {
      const result = await setupBucket(admin, 'ponteguai-public', 5_242_880, true);
      assert.deepEqual([result.action, result.applied], ['create', false]);
      assert.equal(fake.buckets.size, 0);
      assert.ok(fake.seen.every((call) => call.method === 'GET'));
    });

    it('parses its arguments strictly', () => {
      assert.deepEqual(parseSetup(['--dry-run']), { dryRun: true });
      assert.throws(() => parseSetup(['--apply']), /Unknown argument/);
    });
  });

  describe('listing and deleting', () => {
    it('walks folders and pages through every object', async () => {
      for (let i = 1; i <= 5; i += 1) fake.objects.set(key(i), { created_at: OLD, size: 10 * i });
      fake.objects.set(key(6, 'logo'), { created_at: OLD, size: 5 });
      const found: string[] = [];
      for await (const object of admin.listObjects('ponteguai-public')) found.push(object.key);
      assert.deepEqual(found.sort(), [...fake.objects.keys()].sort());
      assert.ok(fake.seen.filter((call) => call.url.includes('/object/list/')).length > 6, 'several pages and folder levels');
    });

    it('deletes in one call per batch and reports failures without leaking the key', async () => {
      fake.objects.set(key(1), { created_at: OLD, size: 1 });
      fake.objects.set(key(2), { created_at: OLD, size: 1 });
      assert.equal(await admin.deleteObjects('ponteguai-public', [key(1), key(2), key(3)]), 2);
      assert.deepEqual((fake.seen.at(-1)!.body as { prefixes: string[] }).prefixes.length, 3);
      assert.equal(fake.seen.at(-1)!.method, 'DELETE');
      fake.failList = true;
      await assert.rejects(async () => {
        for await (const object of admin.listObjects('ponteguai-public')) void object;
      }, (error: Error) => error instanceof GatewayError && !error.message.includes(KEY));
      const down = new SupabaseStorageAdmin({ supabaseUrl: 'http://127.0.0.1:1', serviceRoleKey: KEY, timeoutMs: 500 });
      await assert.rejects(down.getBucket('x'), (error: Error) => error instanceof GatewayError && !error.message.includes(KEY));
    });
  });

  describe('sweep', () => {
    const cutoff = new Date('2026-01-05T00:00:00Z');
    const seed = () => {
      fake.objects.set(key(1), { created_at: OLD, size: 100 }); // referenced
      fake.objects.set(key(2), { created_at: OLD, size: 200 }); // orphan
      fake.objects.set(key(3), { created_at: NEW, size: 300 }); // orphan but too recent
      fake.objects.set(key(4, 'logo'), { created_at: OLD, size: 400 }); // referenced (logo)
      fake.objects.set('somebody/elses/file.txt', { created_at: OLD, size: 1 }); // not ours: untouched
    };

    it('dry run (the default) reports orphans and deletes nothing', async () => {
      seed();
      const report = await sweepStorage(admin, { bucket: 'ponteguai-public', referenced: new Set([key(1), key(4, 'logo')]), olderThan: cutoff, apply: false });
      assert.deepEqual(
        [report.scanned, report.referenced, report.keptRecent, report.keptUnknown, report.orphaned, report.orphanedBytes, report.deleted, report.applied],
        [5, 2, 1, 1, 1, 200, 0, false],
      );
      assert.deepEqual(report.sample, [key(2)]);
      assert.equal(fake.objects.size, 5);
      assert.ok(!fake.seen.some((call) => call.method === 'DELETE'));
    });

    it('--apply deletes only old, unreferenced objects of our shape, in batches', async () => {
      seed();
      for (let i = 10; i < 15; i += 1) fake.objects.set(key(i), { created_at: OLD, size: 1 });
      const report = await sweepStorage(admin, { bucket: 'ponteguai-public', referenced: new Set([key(1), key(4, 'logo')]), olderThan: cutoff, apply: true, batchSize: 2 });
      assert.equal(report.orphaned, 6);
      assert.equal(report.deleted, 6);
      assert.equal(fake.seen.filter((call) => call.method === 'DELETE').length, 3, 'six keys, two per call');
      assert.deepEqual([...fake.objects.keys()].sort(), [key(1), key(3), key(4, 'logo'), 'somebody/elses/file.txt'].sort());
    });

    it('keeps objects of unknown age', async () => {
      fake.objects.set(key(1), { created_at: '', size: 1 });
      const report = await sweepStorage(admin, { bucket: 'ponteguai-public', referenced: new Set(), olderThan: cutoff, apply: true });
      assert.deepEqual([report.keptRecent, report.orphaned], [1, 0]);
      assert.equal(fake.objects.size, 1);
    });

    it('refuses to delete when no reference was found at all (wrong database?) unless told so', async () => {
      seed();
      const refused = await sweepStorage(admin, { bucket: 'ponteguai-public', referenced: new Set(), olderThan: cutoff, apply: true });
      assert.match(refused.refused ?? '', /no image is referenced/);
      assert.equal(fake.objects.size, 5);
      const forced = await sweepStorage(admin, { bucket: 'ponteguai-public', referenced: new Set(), olderThan: cutoff, apply: true, allowEmptyReferences: true });
      assert.equal(forced.refused, null);
      assert.equal(forced.deleted, 3);
    });

    it('parses its arguments: dry run by default, --apply deletes, bounds are checked', () => {
      assert.deepEqual(parseSweep([]), { apply: false, olderThanHours: 24, batchSize: 100, allowEmptyReferences: false });
      assert.deepEqual(parseSweep(['--apply', '--older-than=48', '--batch-size=10', '--allow-empty-references']), { apply: true, olderThanHours: 48, batchSize: 10, allowEmptyReferences: true });
      for (const bad of [['--older-than=0'], ['--older-than=abc'], ['--batch-size=5000'], ['--nope'], ['--apply', '--dry-run']]) assert.throws(() => parseSweep(bad), Error, bad.join(' '));
    });
  });

  it('the upload adapter builds the signed PUT URL under /storage/v1 and hands the browser only the file headers', async () => {
    const storage = new SupabaseStorage({
      supabaseUrl: `${fake.url}/`,
      serviceRoleKey: KEY,
      bucket: 'ponteguai-public',
      fetch: (async () => new Response(JSON.stringify({ url: `/object/upload/sign/ponteguai-public/${key(1)}?token=abc.def.ghi` }))),
    });
    const ticket = await storage.createSignedUpload({ key: key(1), contentType: 'image/png', maxBytes: 1 });
    assert.equal(ticket.uploadUrl, `${fake.url}/storage/v1/object/upload/sign/ponteguai-public/${key(1)}?token=abc.def.ghi`);
    assert.deepEqual(ticket.headers, { 'Content-Type': 'image/png', 'Cache-Control': 'max-age=31536000' });
    assert.ok(!JSON.stringify(ticket).includes(KEY));
  });
});
