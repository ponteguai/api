import { createHmac, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { SignedUpload, StoragePort } from '../application/ports';
import { CONTENT_TYPE_BY_EXTENSION, keyUnderBase, parseObjectKey, type ImageContentType } from '../domain/upload-policy';

export interface LocalStorageOptions {
  /** Folder the files are written to (relative paths resolve against the working directory). */
  directory: string;
  /** Public base URL of the route that serves the files, e.g. `http://localhost:3001/v1/dev-uploads`. */
  publicBaseUrl: string;
  /** Signs upload URLs. */
  secret: Buffer;
  now?: () => Date;
  ttlMs?: number;
}

export interface UploadGrant {
  key: string;
  contentType: string;
  maxBytes: number;
  expires: number;
  signature: string;
}

/**
 * Development only: files live in a local folder and are uploaded to (and served by) this API. It mimics the signed
 * upload flow of a real storage so the dashboard code path is the same. Never enabled in production.
 */
export class LocalStorage implements StoragePort {
  readonly provider = 'local' as const;
  private readonly root: string;
  private readonly base: string;
  private readonly now: () => Date;
  private readonly ttlMs: number;

  constructor(private readonly options: LocalStorageOptions) {
    this.root = path.resolve(options.directory);
    this.base = options.publicBaseUrl.replace(/\/+$/, '');
    this.now = options.now ?? (() => new Date());
    this.ttlMs = options.ttlMs ?? 10 * 60 * 1000;
  }

  createSignedUpload({ key, contentType, maxBytes }: { key: string; contentType: string; maxBytes: number }): Promise<SignedUpload> {
    const expires = this.now().getTime() + this.ttlMs;
    const signature = this.sign(key, contentType, maxBytes, expires);
    const query = new URLSearchParams({ expires: String(expires), maxBytes: String(maxBytes), sig: signature });
    return Promise.resolve({
      uploadUrl: `${this.base}/${key}?${query.toString()}`,
      method: 'PUT',
      headers: { 'Content-Type': contentType },
      expiresAt: new Date(expires),
    });
  }

  publicUrl(key: string): string {
    return `${this.base}/${key}`;
  }

  keyFromPublicUrl(url: string): string | null {
    return keyUnderBase(url, this.base);
  }

  /** True when the grant was signed by this storage for exactly this key, type and size, and has not expired. */
  verifyGrant(grant: UploadGrant): boolean {
    if (!Number.isSafeInteger(grant.expires) || grant.expires < this.now().getTime()) return false;
    const expected = Buffer.from(this.sign(grant.key, grant.contentType, grant.maxBytes, grant.expires), 'hex');
    let given: Buffer;
    try {
      given = Buffer.from(grant.signature, 'hex');
    } catch {
      return false;
    }
    return given.length === expected.length && timingSafeEqual(given, expected);
  }

  async write(key: string, bytes: Buffer): Promise<void> {
    const file = this.fileFor(key);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, bytes);
  }

  async read(key: string): Promise<{ bytes: Buffer; contentType: ImageContentType } | null> {
    const parsed = parseObjectKey(key);
    if (!parsed) return null;
    try {
      return { bytes: await readFile(this.fileFor(key)), contentType: CONTENT_TYPE_BY_EXTENSION[key.slice(key.lastIndexOf('.') + 1)]! };
    } catch {
      return null;
    }
  }

  async exists(key: string): Promise<boolean> {
    try {
      return (await stat(this.fileFor(key))).isFile();
    } catch {
      return false;
    }
  }

  async delete(key: string): Promise<void> {
    await rm(this.fileFor(key), { force: true });
  }

  /** Keys are validated against the generated shape first, so nothing can escape the folder. */
  private fileFor(key: string): string {
    if (!parseObjectKey(key)) throw new Error('invalid object key');
    const file = path.resolve(this.root, ...key.split('/'));
    if (!file.startsWith(this.root + path.sep)) throw new Error('invalid object key');
    return file;
  }

  private sign(key: string, contentType: string, maxBytes: number, expires: number): string {
    return createHmac('sha256', this.options.secret).update(`${key}\n${contentType}\n${maxBytes}\n${expires}`).digest('hex');
  }
}
