import { createHmac } from 'node:crypto';
import { Logger, Module } from '@nestjs/common';
import { RATE_LIMIT_STORE, type RateLimitStore } from '../../shared/application/rate-limit-store.port';
import { ENTITLEMENT_CHECKER, type EntitlementChecker } from '../../shared/application/entitlements.port';
import { INTEGRATION_STATUS, type IntegrationStatusRecorder } from '../../shared/application/integration-status.port';
import { TENANT_TRANSACTION_RUNNER, type TenantTransactionRunner } from '../../shared/application/tenant-transaction-runner.port';
import { ENV, type Env } from '../../shared/infrastructure/config/env';
import { trackIntegration } from '../../shared/infrastructure/observability/integration-status';
import { MetricsService } from '../../shared/infrastructure/observability/metrics';
import { RateLimiter } from '../../shared/infrastructure/http/rate-limit';
import { STOREFRONT_DIRECTORY, type StorefrontDirectory } from '../domains/application/ports';
import { DomainsModule } from '../domains/domains.module';
import { IdentityModule } from '../identity/identity.module';
import { AUDIT_LOGGER, type AuditLogger } from '../audit/application/audit';
import {
  DESIGN_LIMITER,
  DESIGN_MODEL,
  PREVIEW_SECRET,
  REFERENCE_READER,
  THEME_REPOSITORY,
  type DesignModel,
  type ReferenceReader,
  type RequestLimiter,
  type ThemeRepository,
} from './application/ports';
import { CreateThemePreview, GetStoreTheme, GetThemePreview, SaveStoreTheme, SuggestStoreDesign } from './application/use-cases';
import { PublicThemePreviewController, StoreThemeController } from './infrastructure/design.controllers';
import { DrizzleThemeRepository } from './infrastructure/drizzle-theme.repository';
import { OpenAiDesignModel } from './infrastructure/openai-design-model';
import { SafeReferenceReader } from './infrastructure/reference-reader';

type Runner = TenantTransactionRunner;
const logger = new Logger('Design');

@Module({
  imports: [IdentityModule, DomainsModule],
  controllers: [StoreThemeController, PublicThemePreviewController],
  providers: [
    { provide: THEME_REPOSITORY, useClass: DrizzleThemeRepository },
    {
      provide: DESIGN_MODEL,
      inject: [ENV, MetricsService, INTEGRATION_STATUS],
      useFactory: (env: Env, metrics: MetricsService, status: IntegrationStatusRecorder): DesignModel | null => {
        if (!env.LLM_API_KEY) {
          logger.log('LLM_API_KEY is not set: AI design suggestions are disabled');
          return null;
        }
        const model = new OpenAiDesignModel({
          apiKey: env.LLM_API_KEY,
          baseUrl: env.LLM_API_URL,
          model: env.DESIGN_LLM_MODEL ?? env.LLM_MODEL,
          fetch: metrics.instrumentFetch('llm'),
        });
        return trackIntegration(model, 'design_llm', status);
      },
    },
    { provide: REFERENCE_READER, useFactory: (): ReferenceReader => new SafeReferenceReader() },
    // Derived from the master key, so previews need no extra secret and cannot be used for anything else
    {
      provide: PREVIEW_SECRET,
      inject: [ENV],
      useFactory: (env: Env): Buffer => createHmac('sha256', Buffer.from(env.MASTER_KEY, 'base64')).update('store-theme-preview-v1').digest(),
    },
    {
      provide: DESIGN_LIMITER,
      inject: [ENV, RATE_LIMIT_STORE],
      // Suggestions call a paid model: if the counter store is down the request is refused, not left unchecked
      useFactory: (env: Env, store: RateLimitStore): RequestLimiter =>
        new RateLimiter(store, { name: 'design-ai', limit: env.DESIGN_AI_PER_HOUR, windowMs: 60 * 60_000, onStoreError: 'closed' }),
    },
    {
      provide: GetStoreTheme,
      inject: [TENANT_TRANSACTION_RUNNER, THEME_REPOSITORY, DESIGN_MODEL],
      useFactory: (runner: Runner, themes: ThemeRepository, model: DesignModel | null) => new GetStoreTheme(runner, themes, model !== null),
    },
    {
      provide: SaveStoreTheme,
      inject: [TENANT_TRANSACTION_RUNNER, THEME_REPOSITORY, AUDIT_LOGGER],
      useFactory: (runner: Runner, themes: ThemeRepository, audit: AuditLogger) => new SaveStoreTheme(runner, themes, audit),
    },
    {
      provide: CreateThemePreview,
      inject: [TENANT_TRANSACTION_RUNNER, THEME_REPOSITORY, PREVIEW_SECRET],
      useFactory: (runner: Runner, themes: ThemeRepository, secret: Buffer) => new CreateThemePreview(runner, themes, secret),
    },
    {
      provide: GetThemePreview,
      inject: [TENANT_TRANSACTION_RUNNER, STOREFRONT_DIRECTORY, PREVIEW_SECRET],
      useFactory: (runner: Runner, directory: StorefrontDirectory, secret: Buffer) => new GetThemePreview(runner, directory, secret),
    },
    {
      provide: SuggestStoreDesign,
      inject: [TENANT_TRANSACTION_RUNNER, THEME_REPOSITORY, DESIGN_MODEL, REFERENCE_READER, PREVIEW_SECRET, DESIGN_LIMITER, ENTITLEMENT_CHECKER],
      useFactory: (
        runner: Runner,
        themes: ThemeRepository,
        model: DesignModel | null,
        reader: ReferenceReader,
        secret: Buffer,
        limiter: RequestLimiter,
        entitlements: EntitlementChecker,
      ) => new SuggestStoreDesign(runner, themes, model, reader, secret, limiter, undefined, entitlements),
    },
  ],
  exports: [GetStoreTheme, SaveStoreTheme, CreateThemePreview],
})
export class DesignModule {}
