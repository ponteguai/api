import { readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { assertUuid } from '../../../shared/domain/validation';
import type { StorageAdmin, TenantStorageEraser } from '../application/ports';

/** Supabase: lists everything under `<tenantId>/` (folders walked) and deletes it in batches. */
export class SupabaseTenantStorageEraser implements TenantStorageEraser {
  constructor(
    private readonly admin: Pick<StorageAdmin, 'listObjects' | 'deleteObjects'>,
    private readonly bucket: string,
    private readonly batchSize = 100,
  ) {}

  async deleteTenantObjects(tenantId: string): Promise<number> {
    assertUuid(tenantId, 'tenantId');
    const folder = tenantId.toLowerCase();
    const prefix = `${folder}/`;
    const keys: string[] = [];
    for await (const object of this.admin.listObjects(this.bucket, folder)) if (object.key.startsWith(prefix)) keys.push(object.key);
    let removed = 0;
    for (let i = 0; i < keys.length; i += this.batchSize) removed += await this.admin.deleteObjects(this.bucket, keys.slice(i, i + this.batchSize));
    return removed;
  }
}

/** Development storage: the tenant's folder under the local directory. */
export class LocalTenantStorageEraser implements TenantStorageEraser {
  private readonly root: string;

  constructor(directory: string) {
    this.root = path.resolve(directory);
  }

  async deleteTenantObjects(tenantId: string): Promise<number> {
    assertUuid(tenantId, 'tenantId');
    const folder = path.join(this.root, tenantId.toLowerCase());
    const files = await readdir(folder, { recursive: true, withFileTypes: true }).catch(() => []);
    await rm(folder, { recursive: true, force: true });
    return files.filter((entry) => entry.isFile()).length;
  }
}
