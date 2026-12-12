import { Global, Logger, Module } from '@nestjs/common';
import { ENTITLEMENT_CHECKER } from '../../shared/application/entitlements.port';
import { INTEGRATION_STATUS, type IntegrationStatusRecorder } from '../../shared/application/integration-status.port';
import { TENANT_TRANSACTION_RUNNER, type TenantTransactionRunner } from '../../shared/application/tenant-transaction-runner.port';
import { ENV, type Env } from '../../shared/infrastructure/config/env';
import { IdentityModule } from '../identity/identity.module';
import { AUDIT_LOGGER, type AuditLogger } from '../audit/application/audit';
import { WEBHOOK_EVENT_REPOSITORY, type WebhookEventRepository } from '../payments/application/ports';
import { DrizzleWebhookEventRepository } from '../payments/infrastructure/drizzle-gateway-credential.repository';
import {
  GetBillingOverview,
  HandleStripeWebhook,
  ListFeePeriods,
  OpenBillingPortal,
  StartCheckout,
  type RedirectUrls,
  type TenantNames,
} from './application/billing-use-cases';
import { AllowAllEntitlements, PlanEntitlements } from './application/entitlements';
import {
  BILLING_GATEWAY,
  BILLING_WEBHOOK_VERIFIER,
  FEE_PERIOD_REPOSITORY,
  PLAN_CATALOG,
  PLAN_GRANT_REPOSITORY,
  PLAN_REPOSITORY,
  REVENUE_REPOSITORY,
  SUBSCRIPTION_REPOSITORY,
  USAGE_REPOSITORY,
  type BillingGateway,
  type BillingWebhookVerifier,
  type FeePeriodRepository,
  type PlanCatalog,
  type PlanGrantRepository,
  type PlanRepository,
  type RevenueRepository,
  type SubscriptionRepository,
  type UsageRepository,
} from './application/ports';
import { BillingController, STRIPE_WEBHOOK_HANDLER, StripeWebhookController } from './infrastructure/billing.controllers';
import { DrizzlePlanGrantRepository } from './infrastructure/drizzle-plan-grant-repository';
import { createDrizzlePlanCatalog, DrizzlePlanRepository } from './infrastructure/drizzle-plan-repository';
import {
  DrizzleFeePeriodRepository,
  DrizzleRevenueRepository,
  DrizzleSubscriptionRepository,
  DrizzleTenantNames,
  DrizzleUsageRepository,
} from './infrastructure/drizzle-repositories';
import { StripeBillingGateway, StripeWebhookVerifier, stripeOptionsFromEnv } from './infrastructure/stripe-gateway';
import { trackIntegration } from '../../shared/infrastructure/observability/integration-status';
import { MetricsService } from '../../shared/infrastructure/observability/metrics';
import { TenantDatabase } from '../../shared/infrastructure/persistence/tenant-database';

type Runner = TenantTransactionRunner;

const logger = new Logger('Billing');
const TENANT_NAMES = Symbol('TenantNames');
const REDIRECT_URLS = Symbol('RedirectUrls');

const billingEnabled = (env: Env) => Boolean(env.STRIPE_SECRET_KEY);

const stripeOptions = stripeOptionsFromEnv;

/**
 * Plan catalog, limits and the Stripe gateway, needed by the modules that add stores and members and by the admin plan
 * management. Global so they depend on the ports only. Billing disabled: nothing is ever limited and there is no gateway.
 */
@Global()
@Module({
  providers: [
    { provide: PLAN_REPOSITORY, useClass: DrizzlePlanRepository },
    {
      provide: PLAN_CATALOG,
      inject: [TenantDatabase, PLAN_REPOSITORY],
      useFactory: (db: TenantDatabase, repository: PlanRepository): PlanCatalog => createDrizzlePlanCatalog(db, repository),
    },
    {
      provide: BILLING_GATEWAY,
      inject: [ENV, MetricsService, INTEGRATION_STATUS],
      useFactory: (env: Env, metrics: MetricsService, status: IntegrationStatusRecorder): BillingGateway | null => {
        if (!billingEnabled(env)) {
          logger.log('Stripe is not configured: billing is disabled and no plan limits apply');
          return null;
        }
        const gateway = new StripeBillingGateway({ ...stripeOptions(env), observe: (outcome, seconds) => metrics.observeProvider('stripe', outcome, seconds) });
        return trackIntegration(gateway, 'stripe', status);
      },
    },
    { provide: SUBSCRIPTION_REPOSITORY, useClass: DrizzleSubscriptionRepository },
    { provide: USAGE_REPOSITORY, useClass: DrizzleUsageRepository },
    { provide: PLAN_GRANT_REPOSITORY, useClass: DrizzlePlanGrantRepository },
    {
      provide: ENTITLEMENT_CHECKER,
      inject: [ENV, TENANT_TRANSACTION_RUNNER, SUBSCRIPTION_REPOSITORY, USAGE_REPOSITORY, PLAN_CATALOG, PLAN_GRANT_REPOSITORY],
      useFactory: (env: Env, runner: Runner, subscriptions: SubscriptionRepository, usage: UsageRepository, catalog: PlanCatalog, grants: PlanGrantRepository) =>
        billingEnabled(env) ? new PlanEntitlements(runner, subscriptions, usage, catalog, grants) : new AllowAllEntitlements(),
    },
  ],
  exports: [ENTITLEMENT_CHECKER, PLAN_CATALOG, PLAN_REPOSITORY, PLAN_GRANT_REPOSITORY, BILLING_GATEWAY, SUBSCRIPTION_REPOSITORY, USAGE_REPOSITORY],
})
export class EntitlementsModule {}

@Module({
  imports: [IdentityModule],
  controllers: [BillingController, StripeWebhookController],
  providers: [
    { provide: FEE_PERIOD_REPOSITORY, useClass: DrizzleFeePeriodRepository },
    { provide: REVENUE_REPOSITORY, useClass: DrizzleRevenueRepository },
    { provide: WEBHOOK_EVENT_REPOSITORY, useClass: DrizzleWebhookEventRepository },
    { provide: TENANT_NAMES, useClass: DrizzleTenantNames },
    {
      provide: BILLING_WEBHOOK_VERIFIER,
      inject: [ENV],
      useFactory: (env: Env): BillingWebhookVerifier | null =>
        billingEnabled(env) ? new StripeWebhookVerifier(stripeOptions(env), env.STRIPE_WEBHOOK_SECRET!) : null,
    },
    {
      provide: REDIRECT_URLS,
      inject: [ENV],
      useFactory: (env: Env): RedirectUrls | null =>
        env.APP_URL
          ? {
              success: `${env.APP_URL}/settings/billing?checkout=success`,
              cancel: `${env.APP_URL}/settings/billing?checkout=cancelled`,
              return: `${env.APP_URL}/settings/billing`,
            }
          : null,
    },
    {
      provide: GetBillingOverview,
      inject: [ENV, TENANT_TRANSACTION_RUNNER, SUBSCRIPTION_REPOSITORY, FEE_PERIOD_REPOSITORY, REVENUE_REPOSITORY, USAGE_REPOSITORY, PLAN_CATALOG, PLAN_GRANT_REPOSITORY],
      useFactory: (
        env: Env,
        runner: Runner,
        subscriptions: SubscriptionRepository,
        fees: FeePeriodRepository,
        revenue: RevenueRepository,
        usage: UsageRepository,
        catalog: PlanCatalog,
        grants: PlanGrantRepository,
      ) => new GetBillingOverview(billingEnabled(env), runner, subscriptions, fees, revenue, usage, catalog, grants),
    },
    {
      provide: StartCheckout,
      inject: [BILLING_GATEWAY, TENANT_TRANSACTION_RUNNER, SUBSCRIPTION_REPOSITORY, TENANT_NAMES, PLAN_CATALOG, REDIRECT_URLS, AUDIT_LOGGER],
      useFactory: (gateway: BillingGateway | null, runner: Runner, subscriptions: SubscriptionRepository, tenants: TenantNames, catalog: PlanCatalog, urls: RedirectUrls | null, audit: AuditLogger) =>
        new StartCheckout(gateway, runner, subscriptions, tenants, catalog, urls, undefined, audit),
    },
    {
      provide: OpenBillingPortal,
      inject: [BILLING_GATEWAY, TENANT_TRANSACTION_RUNNER, SUBSCRIPTION_REPOSITORY, REDIRECT_URLS, AUDIT_LOGGER],
      useFactory: (gateway: BillingGateway | null, runner: Runner, subscriptions: SubscriptionRepository, urls: RedirectUrls | null, audit: AuditLogger) =>
        new OpenBillingPortal(gateway, runner, subscriptions, urls, audit),
    },
    {
      provide: ListFeePeriods,
      inject: [TENANT_TRANSACTION_RUNNER, FEE_PERIOD_REPOSITORY],
      useFactory: (runner: Runner, fees: FeePeriodRepository) => new ListFeePeriods(runner, fees),
    },
    {
      provide: STRIPE_WEBHOOK_HANDLER,
      inject: [
        BILLING_GATEWAY,
        BILLING_WEBHOOK_VERIFIER,
        TENANT_TRANSACTION_RUNNER,
        SUBSCRIPTION_REPOSITORY,
        FEE_PERIOD_REPOSITORY,
        REVENUE_REPOSITORY,
        WEBHOOK_EVENT_REPOSITORY,
        PLAN_CATALOG,
        AUDIT_LOGGER,
      ],
      useFactory: (
        gateway: BillingGateway | null,
        verifier: BillingWebhookVerifier | null,
        runner: Runner,
        subscriptions: SubscriptionRepository,
        fees: FeePeriodRepository,
        revenue: RevenueRepository,
        events: WebhookEventRepository,
        catalog: PlanCatalog,
        audit: AuditLogger,
      ) =>
        gateway && verifier
          ? new HandleStripeWebhook(verifier, gateway, runner, subscriptions, fees, revenue, events, catalog, (message) => logger.warn(message), undefined, audit)
          : null,
    },
  ],
  exports: [STRIPE_WEBHOOK_HANDLER],
})
export class BillingModule {}
