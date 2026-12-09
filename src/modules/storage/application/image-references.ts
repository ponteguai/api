import type { ImageReferences } from '../../../shared/application/image-references.port';
import { UnavailableError, ValidationError } from '../../../shared/domain/errors';
import { parseObjectKey } from '../domain/upload-policy';
import type { StoragePort } from './ports';

/** Decides which image URLs a tenant may save: its own uploads, or any https URL elsewhere. */
export class StorageImageReferences implements ImageReferences {
  constructor(private readonly storage: StoragePort | null) {}

  owns(url: string): boolean {
    return this.storage?.keyFromPublicUrl(url) != null;
  }

  async assertUsable(tenantId: string, urls: readonly string[]): Promise<void> {
    const storage = this.storage;
    if (!storage) return;
    await Promise.all(
      urls.map(async (url) => {
        const key = storage.keyFromPublicUrl(url);
        if (key === null) return;
        const parsed = new URL(url);
        const foreign = new ValidationError('image URL does not reference an image uploaded by this account');
        if (parsed.search || parsed.hash) throw foreign;
        const object = parseObjectKey(key);
        // No hint about which tenant owns it
        if (!object || object.tenantId !== tenantId.toLowerCase()) throw foreign;
        let present: boolean;
        try {
          present = await storage.exists(key);
        } catch {
          throw new UnavailableError('the image storage is temporarily unavailable, try again in a moment');
        }
        if (!present) throw new ValidationError('image was not uploaded yet: upload it first, then save its URL');
      }),
    );
  }
}
