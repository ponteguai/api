import { Logger, Module } from '@nestjs/common';
import { MetricsService } from '../../shared/infrastructure/observability/metrics';
import { POSTAL_CODE_PROVIDERS, type PostalCodeProvider } from './application/ports';
import { LookupPostalCode } from './application/use-cases';
import { BrasilApiPostalCodes, ViaCepPostalCodes } from './infrastructure/postal-code-providers';
import { PostalCodesController } from './infrastructure/postal-codes.controller';

const logger = new Logger('PostalCodes');

@Module({
  controllers: [PostalCodesController],
  providers: [
    {
      provide: POSTAL_CODE_PROVIDERS,
      inject: [MetricsService],
      useFactory: (metrics: MetricsService): PostalCodeProvider[] => [
        new BrasilApiPostalCodes({ fetch: metrics.instrumentFetch('brasilapi') }),
        new ViaCepPostalCodes({ fetch: metrics.instrumentFetch('viacep') }),
      ],
    },
    {
      provide: LookupPostalCode,
      inject: [POSTAL_CODE_PROVIDERS],
      useFactory: (providers: PostalCodeProvider[]) => new LookupPostalCode(providers, undefined, (message) => logger.warn(message)),
    },
  ],
  exports: [LookupPostalCode],
})
export class PostalCodesModule {}
