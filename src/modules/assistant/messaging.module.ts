import { Logger, Module } from '@nestjs/common';
import { BUYER_WHATSAPP, type BuyerWhatsapp } from '../../shared/application/buyer-whatsapp.port';
import { INTEGRATION_STATUS, type IntegrationStatusRecorder } from '../../shared/application/integration-status.port';
import { SECRET_VAULT, type SecretVault } from '../../shared/application/secret-vault.port';
import { TENANT_TRANSACTION_RUNNER, type TenantTransactionRunner } from '../../shared/application/tenant-transaction-runner.port';
import { ENV, type Env } from '../../shared/infrastructure/config/env';
import { trackIntegration } from '../../shared/infrastructure/observability/integration-status';
import { MetricsService } from '../../shared/infrastructure/observability/metrics';
import { ChannelBuyerWhatsapp } from './application/buyer-whatsapp';
import { INSTANCE_TOKENS, VaultInstanceTokens, type InstanceTokens } from './application/instance-tokens';
import { CHANNEL_REPOSITORY, MESSAGING_GATEWAY, type ChannelRepository, type MessagingGateway } from './application/ports';
import { DrizzleChannelRepository } from './infrastructure/drizzle-assistant.repositories';
import { EvolutionGateway, UnavailableMessagingGateway } from './infrastructure/evolution-gateway';

const logger = new Logger('Messaging');

/**
 * What sending a WhatsApp message needs: the channels, the Evolution gateway and the instances' credentials. It has no
 * dependencies of its own on the order, payment and storefront modules, so they can notify buyers through it
 * (BUYER_WHATSAPP) without a module cycle with the assistant.
 */
@Module({
  providers: [
    { provide: CHANNEL_REPOSITORY, useClass: DrizzleChannelRepository },
    {
      provide: MESSAGING_GATEWAY,
      inject: [ENV, MetricsService, INTEGRATION_STATUS],
      useFactory: (env: Env, metrics: MetricsService, status: IntegrationStatusRecorder): MessagingGateway =>
        env.EVOLUTION_API_URL && env.EVOLUTION_API_KEY
          ? trackIntegration(
              new EvolutionGateway({
                baseUrl: env.EVOLUTION_API_URL,
                apiKey: env.EVOLUTION_API_KEY,
                instancePrefix: env.EVOLUTION_INSTANCE_PREFIX,
                fetch: metrics.instrumentFetch('evolution'),
              }),
              'evolution',
              status,
            )
          : new UnavailableMessagingGateway(),
    },
    { provide: INSTANCE_TOKENS, inject: [SECRET_VAULT], useFactory: (vault: SecretVault): InstanceTokens => new VaultInstanceTokens(vault) },
    {
      provide: BUYER_WHATSAPP,
      inject: [TENANT_TRANSACTION_RUNNER, CHANNEL_REPOSITORY, MESSAGING_GATEWAY, INSTANCE_TOKENS],
      useFactory: (runner: TenantTransactionRunner, channels: ChannelRepository, gateway: MessagingGateway, tokens: InstanceTokens): BuyerWhatsapp =>
        new ChannelBuyerWhatsapp(runner, channels, gateway, tokens, (message, error) => logger.warn(error instanceof Error ? `${message}: ${error.name}` : message)),
    },
  ],
  exports: [CHANNEL_REPOSITORY, MESSAGING_GATEWAY, INSTANCE_TOKENS, BUYER_WHATSAPP],
})
export class MessagingModule {}
