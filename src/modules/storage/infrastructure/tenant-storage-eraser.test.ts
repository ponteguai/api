import assert from 'node:assert/strict';
import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { StorageObjectInfo } from '../application/ports';
import { LocalTenantStorageEraser, SupabaseTenantStorageEraser } from './tenant-storage-eraser';

const TENANT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const STORE = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

describe('tenant storage eraser', () => {
  it('Supabase: lists under the tenant prefix only and deletes in batches', async () => {
    const listed: { bucket: string; prefix: string | undefined }[] = [];
    const deleted: string[][] = [];
    const keys = [1, 2, 3, 4, 5].map((n) => `${TENANT}/${STORE}/product/${n}.webp`);
    const admin = {
      async *listObjects(bucket: string, prefix?: string): AsyncGenerator<StorageObjectInfo> {
        listed.push({ bucket, prefix });
        for (const key of [...keys, 'other-tenant/x/product/y.webp']) yield { key, createdAt: null, sizeBytes: 1 };
      },
      deleteObjects: async (_bucket: string, batch: string[]) => {
        deleted.push(batch);
        return batch.length;
      },
    };

    assert.equal(await new SupabaseTenantStorageEraser(admin, 'bucket', 2).deleteTenantObjects(TENANT.toUpperCase()), 5);
    assert.deepEqual(listed, [{ bucket: 'bucket', prefix: TENANT }]);
    assert.deepEqual(deleted, [keys.slice(0, 2), keys.slice(2, 4), keys.slice(4)]);
    await assert.rejects(new SupabaseTenantStorageEraser(admin, 'bucket').deleteTenantObjects('../etc'), /UUID/);
  });

  it('local: removes the tenant folder and nothing else; a second run finds nothing', async () => {
    const root = path.join(process.cwd(), `.tenant-eraser-test-${process.pid}`);
    try {
      await mkdir(path.join(root, TENANT, STORE, 'logo'), { recursive: true });
      await mkdir(path.join(root, STORE), { recursive: true });
      await writeFile(path.join(root, TENANT, STORE, 'logo', 'a.png'), 'x');
      await writeFile(path.join(root, TENANT, STORE, 'logo', 'b.png'), 'x');
      await writeFile(path.join(root, STORE, 'keep.png'), 'x');
      const eraser = new LocalTenantStorageEraser(root);

      assert.equal(await eraser.deleteTenantObjects(TENANT), 2);
      await assert.rejects(stat(path.join(root, TENANT)));
      assert.ok((await stat(path.join(root, STORE, 'keep.png'))).isFile());
      assert.equal(await eraser.deleteTenantObjects(TENANT), 0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
