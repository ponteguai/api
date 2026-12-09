import { randomUUID } from 'node:crypto';
import type { SecretVault } from '../../../shared/application/secret-vault.port';
import type { TenantTransactionRunner } from '../../../shared/application/tenant-transaction-runner.port';
import { NotFoundError } from '../../../shared/domain/errors';
import { assertUuid } from '../../../shared/domain/validation';
import type { GatewayCredentialRepository } from '../../payments/application/ports';
import { generateWebhookCredentials, parseApiKey, type CarrierCredentialProvider } from '../../payments/domain/gateway-credentials';
import type { CarrierCredentials, CarrierRegistry } from './carrier-gateway';

export const providerOf = (carrierCode: string): CarrierCredentialProvider => `carrier:${carrierCode}`;
export const carrierSecretPurpose = (carrierCode: string, storeId: string) => `gateway-secret:${providerOf(carrierCode)}:${storeId}`;

export interface CarrierCredentialStatus {
  configured: boolean;
  carrierCode: string;
  publicKey: string | null;
  updatedAt: Date | null;
}

/** Stores a tenant's API credentials for a carrier integration, encrypted like the payment gateway keys. */
export class SaveCarrierCredentials {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly credentials: GatewayCredentialRepository,
    private readonly vault: SecretVault,
    private readonly registry: CarrierRegistry,
    private readonly newId: () => string = randomUUID,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async execute(tenantId: string, storeId: string, carrierCode: string, input: { secretKey: unknown; publicKey?: unknown }): Promise<CarrierCredentialStatus> {
    assertUuid(storeId, 'storeId');
    if (!this.registry.get(carrierCode)) throw new NotFoundError('Carrier', carrierCode);
    const secretKey = parseApiKey(input.secretKey, 'secretKey');
    const publicKey = input.publicKey === undefined || input.publicKey === null ? null : parseApiKey(input.publicKey, 'publicKey');
    const secretCiphertext = await this.vault.encrypt(secretKey, { tenantId, purpose: carrierSecretPurpose(carrierCode, storeId) });
    const now = this.now();
    // The table requires webhook credentials: carriers authenticate with their own secrets, so these are never shown
    const unused = generateWebhookCredentials();
    await this.runner.run(tenantId, () =>
      this.credentials.upsert({
        id: this.newId(),
        tenantId,
        storeId,
        provider: providerOf(carrierCode),
        secretCiphertext,
        mode: 'live', // meaningless for carrier keys: the sandbox heuristic applies to payment gateways only
        publicKey,
        webhookUsername: unused.username,
        webhookPasswordHash: unused.passwordHash,
        createdAt: now,
        updatedAt: now,
      }),
    );
    return { configured: true, carrierCode, publicKey, updatedAt: now };
  }
}

export class GetCarrierCredentialStatus {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly credentials: GatewayCredentialRepository,
  ) {}

  async execute(tenantId: string, storeId: string, carrierCode: string): Promise<CarrierCredentialStatus> {
    assertUuid(storeId, 'storeId');
    const record = await this.runner.run(tenantId, () => this.credentials.find(storeId, providerOf(carrierCode)));
    return { configured: record !== null, carrierCode, publicKey: record?.publicKey ?? null, updatedAt: record?.updatedAt ?? null };
  }
}

/** Decrypts the credentials for an integration call (never exposed over HTTP). */
export class ReadCarrierCredentials {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly credentials: GatewayCredentialRepository,
    private readonly vault: SecretVault,
  ) {}

  async execute(tenantId: string, storeId: string, carrierCode: string): Promise<CarrierCredentials | null> {
    const record = await this.runner.run(tenantId, () => this.credentials.find(storeId, providerOf(carrierCode)));
    if (!record) return null;
    const secretKey = await this.vault.decrypt(record.secretCiphertext, { tenantId, purpose: carrierSecretPurpose(carrierCode, storeId) });
    return { secretKey, publicKey: record.publicKey };
  }
}
