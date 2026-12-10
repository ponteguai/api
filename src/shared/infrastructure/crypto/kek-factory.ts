import { EnvelopeSecretVault } from './envelope-secret-vault';
import { LocalKeyEncryptionKey } from './local-key-encryption-key';

export interface KekEnv {
  MASTER_KEY: string;
  MASTER_KEY_ID: string;
}

export interface VaultSetup {
  vault: EnvelopeSecretVault;
  provider: 'local';
}

/**
 * Builds the vault from the environment. Every secret gets its own data key, wrapped by MASTER_KEY (the local key
 * encryption key). The vault itself accepts several keys, so another KeyEncryptionKey provider can be added later
 * without touching its callers.
 */
export function createSecretVault(env: KekEnv): VaultSetup {
  const local = new LocalKeyEncryptionKey(env.MASTER_KEY_ID, Buffer.from(env.MASTER_KEY, 'base64'));
  return { vault: new EnvelopeSecretVault([local], local.keyId), provider: 'local' };
}
