import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { SecretContext, SecretVault } from '../../application/secret-vault.port';
import { kekAad, KeyManagementError, type KeyEncryptionKey } from './key-encryption-key';

const FORMAT_VERSION = 'v1';
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_ID_RE = /^[A-Za-z0-9_-]{1,32}$/;

export class DecryptionError extends Error {
  constructor() {
    super('Unable to decrypt secret');
    this.name = 'DecryptionError';
  }
}

/**
 * Envelope encryption: each secret gets its own random data key (AES-256-GCM),
 * and the data key is wrapped by a KEK. Both layers are bound to tenant + purpose via AAD,
 * so a ciphertext copied to another tenant or field fails to decrypt.
 *
 * Several KEKs can be configured at once: new secrets use the active one, old ones keep decrypting with the KEK whose
 * id they carry (rotation, and migration from the local KEK to KMS). See `pnpm kek:rewrap` to re-encrypt stored secrets.
 *
 * Format: v1.<kekId>.<wrappedDataKey>.<iv|tag|ciphertext>  (base64url segments)
 */
export class EnvelopeSecretVault implements SecretVault {
  private readonly keks = new Map<string, KeyEncryptionKey>();
  private readonly active: KeyEncryptionKey;

  constructor(keks: KeyEncryptionKey[], activeKeyId: string) {
    for (const kek of keks) {
      if (!KEY_ID_RE.test(kek.keyId)) throw new Error(`Invalid KEK id: ${kek.keyId}`);
      this.keks.set(kek.keyId, kek);
    }
    const active = this.keks.get(activeKeyId);
    if (!active) throw new Error(`Active KEK ${activeKeyId} is not configured`);
    this.active = active;
  }

  get activeKeyId(): string {
    return this.active.keyId;
  }

  /** Id of the KEK a ciphertext was wrapped with (null when it is not in the vault's format). */
  static keyIdOf(ciphertext: string): string | null {
    const [version, keyId, ...rest] = ciphertext.split('.');
    return version === FORMAT_VERSION && rest.length === 2 && keyId && KEY_ID_RE.test(keyId) ? keyId : null;
  }

  async encrypt(plaintext: string, context: SecretContext): Promise<string> {
    const dataKey = randomBytes(32);
    try {
      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv('aes-256-gcm', dataKey, iv);
      cipher.setAAD(Buffer.from(kekAad(context), 'utf8'));
      const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
      const payload = Buffer.concat([iv, cipher.getAuthTag(), encrypted]);
      const wrapped = await this.active.wrap(dataKey, context);
      return [FORMAT_VERSION, this.active.keyId, wrapped.toString('base64url'), payload.toString('base64url')].join('.');
    } finally {
      dataKey.fill(0);
    }
  }

  async decrypt(ciphertext: string, context: SecretContext): Promise<string> {
    const parts = ciphertext.split('.');
    const [version, keyId, wrappedB64, payloadB64] = parts;
    if (parts.length !== 4 || version !== FORMAT_VERSION || !keyId || !wrappedB64 || !payloadB64) {
      throw new DecryptionError();
    }
    const kek = this.keks.get(keyId);
    if (!kek) throw new DecryptionError();

    let dataKey: Buffer | undefined;
    try {
      dataKey = await kek.unwrap(Buffer.from(wrappedB64, 'base64url'), context);
      const payload = Buffer.from(payloadB64, 'base64url');
      if (payload.length < IV_BYTES + TAG_BYTES) throw new DecryptionError();
      const iv = payload.subarray(0, IV_BYTES);
      const tag = payload.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
      const data = payload.subarray(IV_BYTES + TAG_BYTES);
      const decipher = createDecipheriv('aes-256-gcm', dataKey, iv);
      decipher.setAAD(Buffer.from(kekAad(context), 'utf8'));
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
    } catch (error) {
      // An outage of the key service is not a bad ciphertext: let callers tell them apart (retry vs. corrupted data)
      if (error instanceof KeyManagementError && error.kind === 'unavailable') throw error;
      throw new DecryptionError();
    } finally {
      dataKey?.fill(0);
    }
  }
}
