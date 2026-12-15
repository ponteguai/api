import { Module } from '@nestjs/common';
import { ConfigModule } from './shared/infrastructure/config/config.module';
import { CryptoModule } from './shared/infrastructure/crypto/crypto.module';
import { EmailModule } from './shared/infrastructure/email/email.module';
import { ObservabilityModule } from './shared/infrastructure/observability/observability.module';
import { PersistenceModule } from './shared/infrastructure/persistence/persistence.module';
import { RedisModule } from './shared/infrastructure/redis/redis.module';
import { CatalogModule } from './modules/catalog/catalog.module';
import { CustomersModule } from './modules/customers/customers.module';
import { AnalyticsModule } from './modules/analytics/analytics.module';
import { DashboardModule } from './modules/dashboard/dashboard.module';
import { DesignModule } from './modules/design/design.module';
import { DomainsModule } from './modules/domains/domains.module';
import { IdentityModule } from './modules/identity/identity.module';
import { OrdersModule } from './modules/orders/orders.module';
import { PaymentsModule } from './modules/payments/payments.module';
import { AssistantModule } from './modules/assistant/assistant.module';
import { AdminModule } from './modules/admin/admin.module';
import { AuditModule } from './modules/audit/audit.module';
import { BillingModule, EntitlementsModule } from './modules/billing/billing.module';
import { StorefrontModule } from './modules/storefront/storefront.module';
import { ReviewsModule } from './modules/reviews/reviews.module';
import { PostalCodesModule } from './modules/postal-codes/postal-codes.module';
import { StorageModule } from './modules/storage/storage.module';
import { McpModule } from './modules/mcp/mcp.module';
import { TenancyModule } from './modules/tenancy/tenancy.module';

@Module({
  imports: [
    ConfigModule,
    PersistenceModule,
    RedisModule,
    ObservabilityModule,
    CryptoModule,
    EmailModule,
    EntitlementsModule,
    IdentityModule,
    AuditModule,
    TenancyModule,
    StorageModule,
    CatalogModule,
    CustomersModule,
    OrdersModule,
    PaymentsModule,
    DomainsModule,
    StorefrontModule,
    ReviewsModule,
    PostalCodesModule,
    AssistantModule,
    BillingModule,
    AdminModule,
    DashboardModule,
    AnalyticsModule,
    DesignModule,
    McpModule,
  ],
})
export class AppModule {}
