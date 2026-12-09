export interface SecretContext {
  tenantId: string;
  /** Binds the ciphertext to its use, e.g. `gateway-secret:pagarme:<storeId>`. */
  purpose: string;
}

export interface SecretVault {
  encrypt(plaintext: string, context: SecretContext): Promise<string>;
  decrypt(ciphertext: string, context: SecretContext): Promise<string>;
}

export const SECRET_VAULT = Symbol('SecretVault');
