import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { ValidationError } from '../../../shared/domain/errors';

export const GATEWAY_PROVIDERS = ['pagarme'] as const;
export type GatewayProvider = (typeof GATEWAY_PROVIDERS)[number];
/** Credentials of a carrier integration share the table and the vault: provider `carrier:<code>`. */
export type CarrierCredentialProvider = `carrier:${string}`;
export type CredentialProvider = GatewayProvider | CarrierCredentialProvider;

/** Whether a store's gateway key is a sandbox (`test`) or a real (`live`) one. Not a secret: it is derived from the key's shape. */
export type CredentialMode = 'test' | 'live';
/** A store's payments mode: the mode of its gateway credentials, or `none` without any. */
export type PaymentsMode = CredentialMode | 'none';

/**
 * `test` when the (trimmed) secret key starts with the lowercase `sk_test_`, which is exactly what the Pagar.me adapter routes
 * to the sandbox host; anything else, including unknown shapes and other letter cases, is `live`.
 */
export function deriveCredentialMode(secretKey: string): CredentialMode {
  return secretKey.trim().startsWith('sk_test_') ? 'test' : 'live';
}

export function parseProvider(value: unknown): GatewayProvider {
  if (typeof value === 'string' && (GATEWAY_PROVIDERS as readonly string[]).includes(value)) {
    return value as GatewayProvider;
  }
  throw new ValidationError(`provider must be one of: ${GATEWAY_PROVIDERS.join(', ')}`);
}

const KEY_RE = /^\S{16,200}$/;

export function parseApiKey(value: unknown, field: string): string {
  if (typeof value !== 'string' || !KEY_RE.test(value.trim())) {
    throw new ValidationError(`${field} must have 16-200 characters and no whitespace`);
  }
  return value.trim();
}

export interface WebhookCredentials {
  username: string;
  /** Plaintext, shown to the tenant once; only its hash is stored. */
  password: string;
  passwordHash: string;
}

export function hashWebhookPassword(password: string): string {
  return createHash('sha256').update(password).digest('hex');
}

// The password is 256 bits of randomness, so a fast hash is sufficient (no need for a slow KDF).
export function generateWebhookCredentials(): WebhookCredentials {
  const password = randomBytes(32).toString('base64url');
  return {
    username: `wh_${randomBytes(8).toString('hex')}`,
    password,
    passwordHash: hashWebhookPassword(password),
  };
}

export function verifyWebhookPassword(storedHash: string, suppliedPassword: string): boolean {
  const expected = Buffer.from(storedHash, 'hex');
  const actual = Buffer.from(hashWebhookPassword(suppliedPassword), 'hex');
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export interface GatewayCredentialRecord {
  id: string;
  tenantId: string;
  storeId: string;
  provider: CredentialProvider;
  secretCiphertext: string;
  /** `test` for sandbox keys (`sk_test_...`), otherwise `live`; recomputed whenever the credentials are saved. */
  mode: CredentialMode;
  publicKey: string | null;
  webhookUsername: string;
  webhookPasswordHash: string;
  createdAt: Date;
  updatedAt: Date;
}
