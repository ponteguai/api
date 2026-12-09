import { createHash } from 'node:crypto';
import { DecryptCommand, EncryptCommand, KMSClient } from '@aws-sdk/client-kms';
import { kekAad, KeyManagementError, type KekContext, type KeyEncryptionKey } from './key-encryption-key';

const DATA_KEY_BYTES = 32;
const CALL_TIMEOUT_MS = 5_000;

/** The two KMS operations the vault needs. Faked in tests; backed by the AWS SDK in production. */
export interface KmsApi {
  encrypt(input: { keyId: string; plaintext: Uint8Array; encryptionContext: Record<string, string> }): Promise<{ ciphertext?: Uint8Array }>;
  decrypt(input: { keyId: string; ciphertext: Uint8Array; encryptionContext: Record<string, string> }): Promise<{ plaintext?: Uint8Array }>;
}

/** Credentials come from the default AWS chain (task/instance role, IRSA, env, SSO): nothing is configured in code. */
export function createAwsKmsApi(region: string, client: Pick<KMSClient, 'send'> = new KMSClient({ region, maxAttempts: 3 })): KmsApi {
  const signal = () => ({ abortSignal: AbortSignal.timeout(CALL_TIMEOUT_MS) });
  return {
    async encrypt({ keyId, plaintext, encryptionContext }) {
      const result = await client.send(new EncryptCommand({ KeyId: keyId, Plaintext: plaintext, EncryptionContext: encryptionContext }), signal());
      return { ciphertext: result.CiphertextBlob };
    },
    async decrypt({ keyId, ciphertext, encryptionContext }) {
      const result = await client.send(
        new DecryptCommand({ KeyId: keyId, CiphertextBlob: ciphertext, EncryptionContext: encryptionContext, EncryptionAlgorithm: 'SYMMETRIC_DEFAULT' }),
        signal(),
      );
      return { plaintext: result.Plaintext };
    },
  };
}

/**
 * Stable short id stored in every ciphertext (`v1.<id>...`) so decryption is routed to the right key even after the
 * configured key changes. Derived from the configured key id/alias/ARN exactly as written.
 */
export const kmsKekId = (awsKeyId: string): string => `kms-${createHash('sha256').update(awsKeyId).digest('hex').slice(0, 12)}`;

// KMS answers these when the ciphertext, the key or the encryption context does not match what was encrypted
const REJECTED = new Set(['InvalidCiphertextException', 'IncorrectKeyException', 'InvalidKeyUsageException']);

function mapError(operation: 'wrap' | 'unwrap', error: unknown): KeyManagementError {
  const name = error instanceof Error ? error.name : '';
  if (operation === 'unwrap' && REJECTED.has(name)) return new KeyManagementError('rejected', 'KMS rejected the wrapped key or its context');
  // Only the error class is exposed: provider messages can contain key ARNs and account ids
  return new KeyManagementError('unavailable', `KMS ${operation === 'wrap' ? 'encrypt' : 'decrypt'} failed${name ? ` (${name})` : ''}`);
}

/**
 * Wraps each data key with AWS KMS. The secret's tenant and purpose travel as the KMS EncryptionContext, so KMS itself
 * refuses to unwrap a data key for another tenant or purpose (and the context is visible in CloudTrail).
 * Needs only kms:Encrypt and kms:Decrypt on the key.
 */
export class AwsKmsKeyEncryptionKey implements KeyEncryptionKey {
  readonly keyId: string;

  constructor(
    private readonly awsKeyId: string,
    private readonly kms: KmsApi,
  ) {
    this.keyId = kmsKekId(awsKeyId);
  }

  private encryptionContext(context: KekContext): Record<string, string> {
    // Flat string map. `aad` is the exact string the data layer authenticates; tenant and purpose are repeated as
    // separate keys so IAM conditions (kms:EncryptionContext:tenant) and CloudTrail searches can use them
    return { tenant: context.tenantId, purpose: context.purpose, aad: kekAad(context) };
  }

  async wrap(dataKey: Buffer, context: KekContext): Promise<Buffer> {
    let ciphertext: Uint8Array | undefined;
    try {
      ({ ciphertext } = await this.kms.encrypt({ keyId: this.awsKeyId, plaintext: dataKey, encryptionContext: this.encryptionContext(context) }));
    } catch (error) {
      throw mapError('wrap', error);
    }
    if (!ciphertext || ciphertext.length === 0) throw new KeyManagementError('unavailable', 'KMS encrypt returned no ciphertext');
    return Buffer.from(ciphertext);
  }

  async unwrap(wrapped: Buffer, context: KekContext): Promise<Buffer> {
    let plaintext: Uint8Array | undefined;
    try {
      ({ plaintext } = await this.kms.decrypt({ keyId: this.awsKeyId, ciphertext: wrapped, encryptionContext: this.encryptionContext(context) }));
    } catch (error) {
      throw mapError('unwrap', error);
    }
    if (!plaintext || plaintext.length !== DATA_KEY_BYTES) throw new KeyManagementError('rejected', 'KMS returned an unusable data key');
    return Buffer.from(plaintext);
  }
}
