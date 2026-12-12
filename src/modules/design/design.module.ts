import { createHmac } from 'node:crypto';
import { Module } from '@nestjs/common';
import { TENANT_TRANSACTION_RUNNER, type TenantTransactionRunner } from '../../shared/application/tenant-transaction-runner.port';
import { ENV, type Env } from '../../shared/infrastructure/config/env';
import { STOREFRONT_DIRECTORY, type StorefrontDirectory } from '../domains/application/ports';
import { DomainsModule } from '../domains/domains.module';
import { IdentityModule } from '../identity/identity.module';
import { AUDIT_LOGGER, type AuditLogger } from '../audit/application/audit';
import { PREVIEW_SECRET, THEME_REPOSITORY, type ThemeRepository } from './application/ports';
import { CreateThemePreview, GetStoreTheme, GetThemePreview, SaveStoreTheme } from './application/use-cases';
import { PublicThemePreviewController, StoreThemeController } from './infrastructure/design.controllers';
import { DrizzleThemeRepository } from './infrastructure/drizzle-theme.repository';

type Runner = TenantTransactionRunner;

@Module({
  imports: [IdentityModule, DomainsModule],
  controllers: [StoreThemeController, PublicThemePreviewController],
  providers: [
    { provide: THEME_REPOSITORY, useClass: DrizzleThemeRepository },
    // Derived from the master key, so previews need no extra secret and cannot be used for anything else
    {
      provide: PREVIEW_SECRET,
      inject: [ENV],
      useFactory: (env: Env): Buffer => createHmac('sha256', Buffer.from(env.MASTER_KEY, 'base64')).update('store-theme-preview-v1').digest(),
    },
    {
      provide: GetStoreTheme,
      inject: [TENANT_TRANSACTION_RUNNER, THEME_REPOSITORY],
      useFactory: (runner: Runner, themes: ThemeRepository) => new GetStoreTheme(runner, themes),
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
  ],
  exports: [GetStoreTheme, SaveStoreTheme, CreateThemePreview],
})
export class DesignModule {}
