import { AwsKmsKeyEncryptionKey, createAwsKmsApi, type KmsApi } from './aws-kms-key-encryption-key';
import { EnvelopeSecretVault } from './envelope-secret-vault';
import type { KeyEncryptionKey } from './key-encryption-key';
import { LocalKeyEncryptionKey } from './local-key-encryption-key';

export interface KekEnv {
  NODE_ENV: 'development' | 'test' | 'production';
  MASTER_KEY: string;
  MASTER_KEY_ID: string;
  KEK_PROVIDER: 'local' | 'aws-kms';
  AWS_KMS_KEY_ID?: string | undefined;
  AWS_KMS_PREVIOUS_KEY_IDS: string[];
  AWS_REGION?: string | undefined;
  ALLOW_LOCAL_KEK: 'true' | 'false';
}

export interface VaultSetup {
  vault: EnvelopeSecretVault;
  provider: 'local' | 'aws-kms';
  /** Conditions the operator should see in the logs at boot. */
  warnings: string[];
}

/**
 * Builds the vault from the environment. New secrets use the configured provider; ciphertexts written under any other
 * configured key (the local KEK, previous KMS keys) keep decrypting, which is what makes rotation and the move from
 * the local KEK to KMS possible without downtime.
 */
export function createSecretVault(env: KekEnv, deps: { kms?: KmsApi } = {}): VaultSetup {
  const warnings: string[] = [];
  const local = new LocalKeyEncryptionKey(env.MASTER_KEY_ID, Buffer.from(env.MASTER_KEY, 'base64'));

  if (env.KEK_PROVIDER === 'local') {
    if (env.NODE_ENV === 'production') {
      warnings.push(
        'SECURITY: the key that protects tenants\' gateway secrets is MASTER_KEY, read from the environment (ALLOW_LOCAL_KEK=true). ' +
          'Anyone who can read this process environment and the database can decrypt every secret. Move to KEK_PROVIDER=aws-kms.',
      );
    }
    return { vault: new EnvelopeSecretVault([local], local.keyId), provider: 'local', warnings };
  }

  if (!env.AWS_KMS_KEY_ID || !env.AWS_REGION) throw new Error('AWS_KMS_KEY_ID and AWS_REGION are required when KEK_PROVIDER=aws-kms');
  const kms = deps.kms ?? createAwsKmsApi(env.AWS_REGION);
  const current = new AwsKmsKeyEncryptionKey(env.AWS_KMS_KEY_ID, kms);
  const keks: KeyEncryptionKey[] = [current];
  for (const previous of env.AWS_KMS_PREVIOUS_KEY_IDS) {
    const kek = new AwsKmsKeyEncryptionKey(previous, kms);
    if (!keks.some((existing) => existing.keyId === kek.keyId)) keks.push(kek);
  }
  keks.push(local); // decrypt-only in practice: nothing new is wrapped with it while KMS is active
  return { vault: new EnvelopeSecretVault(keks, current.keyId), provider: 'aws-kms', warnings };
}
