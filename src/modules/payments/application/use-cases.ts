import { randomUUID } from 'node:crypto';
import type { SecretVault } from '../../../shared/application/secret-vault.port';
import type { TenantTransactionRunner } from '../../../shared/application/tenant-transaction-runner.port';
import { assertUuid } from '../../../shared/domain/validation';
import { NO_AUDIT, type AuditLogger } from '../../audit/application/audit';
import { AUDIT_ACTIONS } from '../../audit/domain/audit';
import {
  deriveCredentialMode,
  generateWebhookCredentials,
  parseApiKey,
  parseProvider,
  type CredentialMode,
  type GatewayProvider,
} from '../domain/gateway-credentials';
import type { GatewayCredentialRepository } from './ports';

export const secretPurpose = (provider: GatewayProvider, storeId: string) => `gateway-secret:${provider}:${storeId}`;

export interface SaveCredentialsResult {
  storeId: string;
  provider: GatewayProvider;
  /** `test` when the key is a sandbox key (`sk_test_...`): the store's new orders are then test orders. */
  mode: CredentialMode;
  publicKey: string | null;
  webhookUsername: string;
  /** Returned only here, once. It cannot be retrieved later. */
  webhookPassword: string;
  /** URL to register in the Pagar.me dashboard (with the username/password above as Basic auth). */
  webhookUrl: string | null;
  updatedAt: Date;
}

export class SaveGatewayCredentials {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly credentials: GatewayCredentialRepository,
    private readonly vault: SecretVault,
    private readonly publicApiUrl: string | null = null,
    private readonly newId: () => string = randomUUID,
    private readonly now: () => Date = () => new Date(),
    private readonly audit: AuditLogger = NO_AUDIT,
  ) {}

  async execute(
    tenantId: string,
    storeId: string,
    providerInput: unknown,
    input: { secretKey: unknown; publicKey?: unknown },
  ): Promise<SaveCredentialsResult> {
    assertUuid(storeId, 'storeId');
    const provider = parseProvider(providerInput);
    const secretKey = parseApiKey(input.secretKey, 'secretKey');
    const publicKey = input.publicKey === undefined || input.publicKey === null ? null : parseApiKey(input.publicKey, 'publicKey');

    const webhook = generateWebhookCredentials();
    const secretCiphertext = await this.vault.encrypt(secretKey, { tenantId, purpose: secretPurpose(provider, storeId) });
    const mode = deriveCredentialMode(secretKey);
    const now = this.now();

    await this.runner.run(tenantId, async () => {
      const previous = await this.credentials.find(storeId, provider);
      await this.credentials.upsert({
        id: this.newId(),
        tenantId,
        storeId,
        provider,
        secretCiphertext,
        mode,
        publicKey,
        webhookUsername: webhook.username,
        webhookPasswordHash: webhook.passwordHash,
        createdAt: now,
        updatedAt: now,
      });
      // Which provider, store and mode only: never the keys, the webhook user or its password
      await this.audit.record({
        tenantId,
        storeId,
        action: AUDIT_ACTIONS.gatewayCredentialsSaved,
        entityType: 'gateway_credentials',
        entityId: storeId,
        summary: `${provider} credentials saved for a store (${mode} mode)`,
        changes: { provider, storeId, mode: { before: previous?.mode ?? null, after: mode } },
      });
    });

    return {
      storeId,
      provider,
      mode,
      publicKey,
      webhookUsername: webhook.username,
      webhookPassword: webhook.password,
      webhookUrl: this.publicApiUrl ? `${this.publicApiUrl}/webhooks/${provider}/${storeId}` : null,
      updatedAt: now,
    };
  }
}

export interface CredentialStatus {
  configured: boolean;
  provider: GatewayProvider;
  /** `test` / `live` once configured, null otherwise. Derived from the key's shape; the key itself is never returned. */
  mode: CredentialMode | null;
  publicKey: string | null;
  webhookUsername: string | null;
  updatedAt: Date | null;
}

/** Never exposes the secret key. */
export class GetGatewayCredentialStatus {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly credentials: GatewayCredentialRepository,
  ) {}

  async execute(tenantId: string, storeId: string, providerInput: unknown): Promise<CredentialStatus> {
    assertUuid(storeId, 'storeId');
    const provider = parseProvider(providerInput);
    const record = await this.runner.run(tenantId, () => this.credentials.find(storeId, provider));
    return {
      configured: record !== null,
      provider,
      mode: record?.mode ?? null,
      publicKey: record?.publicKey ?? null,
      webhookUsername: record?.webhookUsername ?? null,
      updatedAt: record?.updatedAt ?? null,
    };
  }
}
