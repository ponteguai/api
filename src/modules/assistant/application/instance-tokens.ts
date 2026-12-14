import type { SecretVault } from '../../../shared/application/secret-vault.port';
import type { Channel } from '../domain/conversation';

export const instanceTokenPurpose = (channelId: string): string => `evolution-instance-token:${channelId}`;

export const INSTANCE_TOKENS = Symbol('InstanceTokens');

/** Seals and opens the per-instance credential a gatekeeper hands out (see EVOLUTION_INSTANCE_PREFIX). */
export interface InstanceTokens {
  seal(tenantId: string, channelId: string, token: string | null): Promise<string | null>;
  open(channel: Pick<Channel, 'id' | 'tenantId' | 'instanceTokenCiphertext'>): Promise<string | null>;
}

export class VaultInstanceTokens implements InstanceTokens {
  constructor(private readonly vault: SecretVault) {}

  async seal(tenantId: string, channelId: string, token: string | null): Promise<string | null> {
    return token ? this.vault.encrypt(token, { tenantId, purpose: instanceTokenPurpose(channelId) }) : null;
  }

  async open(channel: Pick<Channel, 'id' | 'tenantId' | 'instanceTokenCiphertext'>): Promise<string | null> {
    return channel.instanceTokenCiphertext
      ? this.vault.decrypt(channel.instanceTokenCiphertext, { tenantId: channel.tenantId, purpose: instanceTokenPurpose(channel.id) })
      : null;
  }
}

/** Without a vault (tests): no channel has a token. */
export const NO_INSTANCE_TOKENS: InstanceTokens = {
  seal: () => Promise.resolve(null),
  open: () => Promise.resolve(null),
};
