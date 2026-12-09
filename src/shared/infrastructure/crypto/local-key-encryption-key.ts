import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { kekAad, type KekContext, type KeyEncryptionKey } from './key-encryption-key';

const IV_BYTES = 12;
const TAG_BYTES = 16;

/**
 * KEK backed by a key held in process memory (loaded from env).
 * Suitable for development; production should use a KMS-backed KeyEncryptionKey (see AwsKmsKeyEncryptionKey).
 */
export class LocalKeyEncryptionKey implements KeyEncryptionKey {
  constructor(
    readonly keyId: string,
    private readonly key: Buffer,
  ) {
    if (key.length !== 32) throw new Error('KEK must be exactly 32 bytes');
  }

  // The port is async (KMS adapters are remote); this one is synchronous, but failures must still surface as rejections
  // eslint-disable-next-line @typescript-eslint/require-await
  async wrap(dataKey: Buffer, context: KekContext): Promise<Buffer> {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(Buffer.from(kekAad(context), 'utf8'));
    const encrypted = Buffer.concat([cipher.update(dataKey), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), encrypted]);
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- see wrap()
  async unwrap(wrapped: Buffer, context: KekContext): Promise<Buffer> {
    if (wrapped.length <= IV_BYTES + TAG_BYTES) throw new Error('Invalid wrapped key');
    const iv = wrapped.subarray(0, IV_BYTES);
    const tag = wrapped.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
    const data = wrapped.subarray(IV_BYTES + TAG_BYTES);
    const decipher = createDecipheriv('aes-256-gcm', this.key, iv);
    decipher.setAAD(Buffer.from(kekAad(context), 'utf8'));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]);
  }
}
