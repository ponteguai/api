import { Global, Logger, Module } from '@nestjs/common';
import { SECRET_VAULT } from '../../application/secret-vault.port';
import { ENV, type Env } from '../config/env';
import { createSecretVault } from './kek-factory';

@Global()
@Module({
  providers: [
    {
      provide: SECRET_VAULT,
      inject: [ENV],
      useFactory: (env: Env) => {
        const { vault, provider, warnings } = createSecretVault(env);
        const logger = new Logger('Crypto');
        for (const warning of warnings) logger.warn(warning);
        logger.log(`Secrets are wrapped with the ${provider} key encryption key (${vault.activeKeyId})`);
        return vault;
      },
    },
  ],
  exports: [SECRET_VAULT],
})
export class CryptoModule {}
