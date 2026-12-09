/** Identifies what a data key protects. Implementations must bind the wrapped key to it (AAD / KMS EncryptionContext). */
export interface KekContext {
  tenantId: string;
  purpose: string;
}

/** The canonical string form of a context, used as AAD by every layer. */
export const kekAad = (context: KekContext): string => `${context.tenantId}:${context.purpose}`;

export interface KeyEncryptionKey {
  readonly keyId: string;
  wrap(dataKey: Buffer, context: KekContext): Promise<Buffer>;
  unwrap(wrapped: Buffer, context: KekContext): Promise<Buffer>;
}

/**
 * The key management service refused or could not perform an operation.
 * - `rejected`: the ciphertext, key or context is wrong (permanent for this input);
 * - `unavailable`: throttling, network, permissions or service outage (retrying later may work).
 * The message never carries key material, key ARNs or provider error text.
 */
export class KeyManagementError extends Error {
  constructor(
    readonly kind: 'rejected' | 'unavailable',
    message: string,
  ) {
    super(message);
    this.name = 'KeyManagementError';
  }
}
