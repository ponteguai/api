import { Logger, Module } from '@nestjs/common';
import { SECRET_VAULT, type SecretVault } from '../../shared/application/secret-vault.port';
import { BUYER_WHATSAPP, type BuyerWhatsapp } from '../../shared/application/buyer-whatsapp.port';
import { EMAIL_SENDER, type EmailSender } from '../../shared/application/email-sender.port';
import { STAFF_ALERTS, type StaffAlerts } from '../../shared/application/staff-alerts.port';
import { TENANT_TRANSACTION_RUNNER, type TenantTransactionRunner } from '../../shared/application/tenant-transaction-runner.port';
import { CUSTOMER_REPOSITORY, type CustomerRepository } from '../customers/application/ports';
import { AUDIT_LOGGER, type AuditLogger } from '../audit/application/audit';
import { CustomersModule } from '../customers/customers.module';
import { STOREFRONT_DIRECTORY, type StorefrontDirectory } from '../domains/application/ports';
import { DomainsModule } from '../domains/domains.module';
import { IdentityModule } from '../identity/identity.module';
import { MessagingModule } from '../assistant/messaging.module';
import { ORDER_REPOSITORY, type OrderRepository } from '../orders/application/ports';
import { SHIPMENT_EVENT_REPOSITORY, type ShipmentEventRepository } from '../orders/application/shipment-events';
import { OrdersModule } from '../orders/orders.module';
import { CreatePaymentLink } from '../payments/application/payment-use-cases';
import { GATEWAY_CREDENTIAL_REPOSITORY, PAYMENT_REPOSITORY, REFUND_REPOSITORY, type GatewayCredentialRepository, type PaymentRepository, type RefundRepository } from '../payments/application/ports';
import { PaymentsModule } from '../payments/payments.module';
import { STORE_REPOSITORY, type StoreRepository } from '../tenancy/application/ports';
import { TenancyModule } from '../tenancy/tenancy.module';
import {
  CHECKOUT_NOTIFIER,
  ORDER_ACCESS_REPOSITORY,
  STORE_CATALOG_REPOSITORY,
  type CheckoutNotifier,
  type OrderAccessRepository,
  type StoreCatalogRepository,
} from './application/ports';
import {
  CreateOrderShareLink,
  CreatePublicPaymentLink,
  GetPublicFacets,
  GetPublicOrder,
  GetPublicProduct,
  GetPublicStore,
  ListPublicProducts,
  ListStoreProducts,
  OrderAccess,
  PublishStoreProduct,
  QuoteCart,
  StoreLocator,
  StorefrontCheckout,
  UnpublishStoreProduct,
} from './application/use-cases';
import { DrizzleOrderAccessRepository, DrizzleStoreCatalogRepository } from './infrastructure/drizzle-storefront.repositories';
import { EmailCheckoutNotifier } from './infrastructure/email-checkout-notifier';
import { PublicStorefrontApiController, StoreCatalogController } from './infrastructure/storefront.controllers';

type Runner = TenantTransactionRunner;
const logger = new Logger('Notifications');

@Module({
  imports: [IdentityModule, DomainsModule, OrdersModule, PaymentsModule, CustomersModule, TenancyModule, MessagingModule],
  controllers: [StoreCatalogController, PublicStorefrontApiController],
  providers: [
    { provide: STORE_CATALOG_REPOSITORY, useClass: DrizzleStoreCatalogRepository },
    { provide: ORDER_ACCESS_REPOSITORY, useClass: DrizzleOrderAccessRepository },
    {
      provide: CHECKOUT_NOTIFIER,
      inject: [EMAIL_SENDER, STAFF_ALERTS, BUYER_WHATSAPP],
      useFactory: (sender: EmailSender, alerts: StaffAlerts, whatsapp: BuyerWhatsapp) =>
        new EmailCheckoutNotifier(sender, alerts, (message) => logger.warn(message), whatsapp),
    },
    {
      provide: StoreLocator,
      inject: [TENANT_TRANSACTION_RUNNER, STOREFRONT_DIRECTORY],
      useFactory: (runner: Runner, directory: StorefrontDirectory) => new StoreLocator(runner, directory),
    },
    {
      provide: GetPublicStore,
      inject: [TENANT_TRANSACTION_RUNNER, STOREFRONT_DIRECTORY],
      useFactory: (runner: Runner, directory: StorefrontDirectory) => new GetPublicStore(runner, directory),
    },
    {
      provide: OrderAccess,
      inject: [TENANT_TRANSACTION_RUNNER, ORDER_ACCESS_REPOSITORY],
      useFactory: (runner: Runner, access: OrderAccessRepository) => new OrderAccess(runner, access),
    },
    {
      provide: ListStoreProducts,
      inject: [TENANT_TRANSACTION_RUNNER, STORE_CATALOG_REPOSITORY],
      useFactory: (runner: Runner, catalog: StoreCatalogRepository) => new ListStoreProducts(runner, catalog),
    },
    {
      provide: PublishStoreProduct,
      inject: [TENANT_TRANSACTION_RUNNER, STORE_CATALOG_REPOSITORY, AUDIT_LOGGER],
      useFactory: (runner: Runner, catalog: StoreCatalogRepository, audit: AuditLogger) => new PublishStoreProduct(runner, catalog, undefined, audit),
    },
    {
      provide: UnpublishStoreProduct,
      inject: [TENANT_TRANSACTION_RUNNER, STORE_CATALOG_REPOSITORY, AUDIT_LOGGER],
      useFactory: (runner: Runner, catalog: StoreCatalogRepository, audit: AuditLogger) => new UnpublishStoreProduct(runner, catalog, audit),
    },
    {
      provide: ListPublicProducts,
      inject: [TENANT_TRANSACTION_RUNNER, StoreLocator, STORE_CATALOG_REPOSITORY],
      useFactory: (runner: Runner, locator: StoreLocator, catalog: StoreCatalogRepository) => new ListPublicProducts(runner, locator, catalog),
    },
    {
      provide: GetPublicProduct,
      inject: [TENANT_TRANSACTION_RUNNER, StoreLocator, STORE_CATALOG_REPOSITORY],
      useFactory: (runner: Runner, locator: StoreLocator, catalog: StoreCatalogRepository) => new GetPublicProduct(runner, locator, catalog),
    },
    {
      provide: GetPublicFacets,
      inject: [TENANT_TRANSACTION_RUNNER, StoreLocator, STORE_CATALOG_REPOSITORY],
      useFactory: (runner: Runner, locator: StoreLocator, catalog: StoreCatalogRepository) => new GetPublicFacets(runner, locator, catalog),
    },
    {
      provide: QuoteCart,
      inject: [TENANT_TRANSACTION_RUNNER, StoreLocator, STORE_CATALOG_REPOSITORY],
      useFactory: (runner: Runner, locator: StoreLocator, catalog: StoreCatalogRepository) => new QuoteCart(runner, locator, catalog),
    },
    {
      provide: StorefrontCheckout,
      inject: [
        TENANT_TRANSACTION_RUNNER,
        StoreLocator,
        STORE_CATALOG_REPOSITORY,
        CUSTOMER_REPOSITORY,
        ORDER_REPOSITORY,
        ORDER_ACCESS_REPOSITORY,
        SECRET_VAULT,
        CreatePaymentLink,
        CHECKOUT_NOTIFIER,
        GATEWAY_CREDENTIAL_REPOSITORY,
      ],
      useFactory: (
        runner: Runner,
        locator: StoreLocator,
        catalog: StoreCatalogRepository,
        customers: CustomerRepository,
        orders: OrderRepository,
        access: OrderAccessRepository,
        vault: SecretVault,
        paymentLinks: CreatePaymentLink,
        notifier: CheckoutNotifier,
        credentials: GatewayCredentialRepository,
      ) => new StorefrontCheckout(runner, locator, catalog, customers, orders, access, vault, paymentLinks, undefined, notifier, credentials),
    },
    {
      provide: GetPublicOrder,
      inject: [TENANT_TRANSACTION_RUNNER, OrderAccess, ORDER_REPOSITORY, STORE_REPOSITORY, PAYMENT_REPOSITORY, SHIPMENT_EVENT_REPOSITORY, REFUND_REPOSITORY],
      useFactory: (runner: Runner, orderAccess: OrderAccess, orders: OrderRepository, stores: StoreRepository, payments: PaymentRepository, events: ShipmentEventRepository, refunds: RefundRepository) =>
        new GetPublicOrder(runner, orderAccess, orders, stores, payments, events, refunds),
    },
    {
      provide: CreatePublicPaymentLink,
      inject: [OrderAccess, CreatePaymentLink],
      useFactory: (orderAccess: OrderAccess, paymentLinks: CreatePaymentLink) => new CreatePublicPaymentLink(orderAccess, paymentLinks),
    },
    {
      provide: CreateOrderShareLink,
      inject: [TENANT_TRANSACTION_RUNNER, ORDER_REPOSITORY, ORDER_ACCESS_REPOSITORY, AUDIT_LOGGER],
      useFactory: (runner: Runner, orders: OrderRepository, access: OrderAccessRepository, audit: AuditLogger) => new CreateOrderShareLink(runner, orders, access, audit),
    },
  ],
  exports: [StorefrontCheckout, STORE_CATALOG_REPOSITORY, ListStoreProducts, OrderAccess],
})
export class StorefrontModule {}
