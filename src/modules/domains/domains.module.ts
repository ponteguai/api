import { Module } from '@nestjs/common';
import { TENANT_TRANSACTION_RUNNER, type TenantTransactionRunner } from '../../shared/application/tenant-transaction-runner.port';
import { ENV, type Env } from '../../shared/infrastructure/config/env';
import { MetricsService } from '../../shared/infrastructure/observability/metrics';
import { PublicRateLimitGuard } from '../../shared/infrastructure/http/rate-limit';
import { IdentityModule } from '../identity/identity.module';
import { AUDIT_LOGGER, type AuditLogger } from '../audit/application/audit';
import {
  DOMAIN_PROVISIONER,
  STORE_DOMAIN_REPOSITORY,
  STOREFRONT_DIRECTORY,
  type DomainProvisioner,
  type StoreDomainRepository,
  type StorefrontDirectory,
} from './application/ports';
import { AddStoreDomain, ListStoreDomains, RemoveStoreDomain, ResolveStorefront, VerifyStoreDomain } from './application/use-cases';
import { ResolvePublicCors } from './application/cors-use-cases';
import { DrizzleStoreDomainRepository, DrizzleStorefrontDirectory } from './infrastructure/drizzle-domain.repositories';
import { PublicStorefrontController, StoreDomainsController } from './infrastructure/domains.controllers';
import { DevelopmentDomainProvisioner, UnavailableDomainProvisioner } from './infrastructure/provisioners';
import { VercelDomainProvisioner } from './infrastructure/vercel-domain.provisioner';

type Runner = TenantTransactionRunner;

function buildProvisioner(env: Env, metrics: MetricsService): DomainProvisioner {
  if (env.VERCEL_API_TOKEN && env.VERCEL_PROJECT_ID) {
    return new VercelDomainProvisioner({
      apiToken: env.VERCEL_API_TOKEN,
      projectId: env.VERCEL_PROJECT_ID,
      teamId: env.VERCEL_TEAM_ID,
      apiUrl: env.VERCEL_API_URL,
      fetch: metrics.instrumentFetch('vercel'),
    });
  }
  return env.NODE_ENV === 'production' ? new UnavailableDomainProvisioner() : new DevelopmentDomainProvisioner();
}

@Module({
  imports: [IdentityModule],
  controllers: [StoreDomainsController, PublicStorefrontController],
  providers: [
    PublicRateLimitGuard,
    { provide: STORE_DOMAIN_REPOSITORY, useClass: DrizzleStoreDomainRepository },
    { provide: STOREFRONT_DIRECTORY, useClass: DrizzleStorefrontDirectory },
    { provide: DOMAIN_PROVISIONER, inject: [ENV, MetricsService], useFactory: buildProvisioner },
    {
      provide: AddStoreDomain,
      inject: [TENANT_TRANSACTION_RUNNER, STORE_DOMAIN_REPOSITORY, DOMAIN_PROVISIONER, ENV, AUDIT_LOGGER],
      useFactory: (runner: Runner, domains: StoreDomainRepository, provisioner: DomainProvisioner, env: Env, audit: AuditLogger) =>
        new AddStoreDomain(runner, domains, provisioner, env.PLATFORM_DOMAIN ?? null, undefined, audit),
    },
    {
      provide: ListStoreDomains,
      inject: [TENANT_TRANSACTION_RUNNER, STORE_DOMAIN_REPOSITORY],
      useFactory: (runner: Runner, domains: StoreDomainRepository) => new ListStoreDomains(runner, domains),
    },
    {
      provide: VerifyStoreDomain,
      inject: [TENANT_TRANSACTION_RUNNER, STORE_DOMAIN_REPOSITORY, DOMAIN_PROVISIONER, AUDIT_LOGGER],
      useFactory: (runner: Runner, domains: StoreDomainRepository, provisioner: DomainProvisioner, audit: AuditLogger) =>
        new VerifyStoreDomain(runner, domains, provisioner, undefined, audit),
    },
    {
      provide: RemoveStoreDomain,
      inject: [TENANT_TRANSACTION_RUNNER, STORE_DOMAIN_REPOSITORY, DOMAIN_PROVISIONER, AUDIT_LOGGER],
      useFactory: (runner: Runner, domains: StoreDomainRepository, provisioner: DomainProvisioner, audit: AuditLogger) =>
        new RemoveStoreDomain(runner, domains, provisioner, audit),
    },
    {
      provide: ResolveStorefront,
      inject: [TENANT_TRANSACTION_RUNNER, STOREFRONT_DIRECTORY, ENV],
      useFactory: (runner: Runner, directory: StorefrontDirectory, env: Env) =>
        new ResolveStorefront(runner, directory, env.PLATFORM_DOMAIN ?? null),
    },
    {
      provide: ResolvePublicCors,
      inject: [TENANT_TRANSACTION_RUNNER, STOREFRONT_DIRECTORY, ENV],
      useFactory: (runner: Runner, directory: StorefrontDirectory, env: Env) =>
        new ResolvePublicCors(runner, directory, env.PLATFORM_DOMAIN ?? null),
    },
  ],
  exports: [ResolveStorefront, ResolvePublicCors, STOREFRONT_DIRECTORY],
})
export class DomainsModule {}
