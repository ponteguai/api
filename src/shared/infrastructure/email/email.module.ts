import { Global, Logger, Module } from '@nestjs/common';
import { EMAIL_SENDER } from '../../application/email-sender.port';
import { INTEGRATION_STATUS, type IntegrationStatusRecorder } from '../../application/integration-status.port';
import { ENV, type Env } from '../config/env';
import { MetricsService } from '../observability/metrics';
import { FailoverEmailSender, recordEmailOutcomes } from './failover-email-sender';
import { buildSmtpConfigs } from './provider-config';
import { SmtpEmailProvider, type EmailProvider } from './smtp-provider';

const logger = new Logger('Email');

@Global()
@Module({
  providers: [
    {
      provide: EMAIL_SENDER,
      inject: [ENV, MetricsService, INTEGRATION_STATUS],
      useFactory: (env: Env, metrics: MetricsService, status: IntegrationStatusRecorder) => {
        const defaults = { from: env.EMAIL_FROM ?? '', fromName: env.EMAIL_FROM_NAME, replyTo: env.SUPPORT_EMAIL };
        const providers: EmailProvider[] = buildSmtpConfigs(env)
          .map((config) => new SmtpEmailProvider(config, defaults))
          .map((provider): EmailProvider => ({ name: provider.name, send: (message) => metrics.timed(`email_${provider.name}`, () => provider.send(message)) }))
          .map((provider) => recordEmailOutcomes(provider, status));
        logger.log(providers.length ? `Providers (in failover order): ${providers.map((p) => p.name).join(', ')}` : 'No provider configured: e-mail is disabled');
        return new FailoverEmailSender(providers, (message) => logger.warn(message));
      },
    },
  ],
  exports: [EMAIL_SENDER],
})
export class EmailModule {}
