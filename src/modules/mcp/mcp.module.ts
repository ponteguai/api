import { Logger, Module } from '@nestjs/common';
import { RATE_LIMIT_STORE, type RateLimitStore } from '../../shared/application/rate-limit-store.port';
import { ENV, type Env } from '../../shared/infrastructure/config/env';
import { APP_VERSION } from '../../shared/infrastructure/config/version';
import { RateLimiter } from '../../shared/infrastructure/http/rate-limit';
import { MetricsService } from '../../shared/infrastructure/observability/metrics';
import { runWithTool } from '../../shared/infrastructure/observability/request-context';
import { ApproveOrderRequest, GetOrderRequest, ListOrderRequests, RejectOrderRequest } from '../assistant/application/management-use-cases';
import { AssistantModule } from '../assistant/assistant.module';
import { CreateProduct, GetCatalogFacets, GetProduct, ListProducts, UpdateProduct } from '../catalog/application/use-cases';
import { CatalogModule } from '../catalog/catalog.module';
import { GetCustomer, ListCustomers, UpdateCustomer } from '../customers/application/use-cases';
import { CustomersModule } from '../customers/customers.module';
import { CreateThemePreview, GetStoreTheme, SaveStoreTheme } from '../design/application/use-cases';
import { DesignModule } from '../design/design.module';
import { AuthenticateToken, GetMe, ResolveTenantAccess } from '../identity/application/account-use-cases';
import { IdentityModule } from '../identity/identity.module';
import { CARRIER_REGISTRY, type CarrierRegistry } from '../orders/application/carrier-gateway';
import { ListShipmentEvents, RecordShipmentNote } from '../orders/application/shipment-events';
import { AddShipment, CancelOrder, GetOrder, ListOrders, MarkOrderPaid, UpdateShipment } from '../orders/application/use-cases';
import { OrdersModule } from '../orders/orders.module';
import { ListOrderPayments } from '../payments/application/payment-use-cases';
import { ListOrderRefunds } from '../payments/application/refund-use-cases';
import { PaymentsModule } from '../payments/payments.module';
import { ListStoreProducts } from '../storefront/application/use-cases';
import { StorefrontModule } from '../storefront/storefront.module';
import { GetStore, ListStores, UpdateStore } from '../tenancy/application/use-cases';
import { TenancyModule } from '../tenancy/tenancy.module';
import { MCP_TOKEN_VERIFIER, type McpTokenVerifier } from './application/ports';
import { ResolveMcpTenant } from './application/tenant-resolution';
import { McpToolService } from './application/tool-service';
import type { McpUseCases } from './application/use-cases';
import { clerkFrontendApiUrl, parseMcpResourceUrl } from './domain/resource';
import { ClerkMcpTokenVerifier, createClerkOAuthClient } from './infrastructure/clerk-mcp-token-verifier';
import { McpHttpGateway, type McpHttpConfig } from './infrastructure/mcp-http';
import { StoreMcpRateLimits } from './infrastructure/mcp-rate-limits';
import { McpController } from './infrastructure/mcp.controller';
import { buildTools } from './infrastructure/tools';

const MCP_USE_CASES = Symbol('McpUseCases');
const logger = new Logger('Mcp');

/** Stands in while the MCP server is off: never reached (the gateway answers 404 first), and refuses everything if it ever were. */
const DISABLED_VERIFIER: McpTokenVerifier = { verify: () => Promise.resolve({ ok: false, kind: 'invalid', description: 'The MCP server is disabled.' }) };

function mcpHttpConfig(env: Env): McpHttpConfig {
  const enabled = env.MCP_ENABLED === 'true' && Boolean(env.MCP_RESOURCE_URL) && Boolean(env.CLERK_PUBLISHABLE_KEY);
  return {
    enabled,
    resource: enabled ? parseMcpResourceUrl(env.MCP_RESOURCE_URL!, { production: env.NODE_ENV === 'production' }) : null,
    authorizationServer: enabled ? clerkFrontendApiUrl(env.CLERK_PUBLISHABLE_KEY!) : null,
    timeoutMs: env.MCP_REQUEST_TIMEOUT_MS,
    version: APP_VERSION,
  };
}

/**
 * The authenticated MCP server: AI clients (Claude, Cursor, VS Code...) sign in with OAuth through Clerk and operate the
 * shop with the tools in `infrastructure/tools`, which call the same application use cases as the dashboard API.
 * Off unless MCP_ENABLED=true, and each company must opt in (tenants.ai_access_enabled).
 */
@Module({
  imports: [IdentityModule, TenancyModule, CatalogModule, CustomersModule, OrdersModule, PaymentsModule, StorefrontModule, DesignModule, AssistantModule],
  controllers: [McpController],
  providers: [
    {
      provide: MCP_TOKEN_VERIFIER,
      inject: [ENV],
      useFactory: (env: Env): McpTokenVerifier => {
        const config = mcpHttpConfig(env);
        if (!config.enabled || !config.resource) {
          logger.log('MCP_ENABLED is not true: the MCP endpoint answers 404');
          return DISABLED_VERIFIER;
        }
        logger.log(`MCP server enabled at ${config.resource.url}`);
        return new ClerkMcpTokenVerifier({ client: createClerkOAuthClient({ secretKey: env.CLERK_SECRET_KEY, publishableKey: env.CLERK_PUBLISHABLE_KEY! }), resourceUrl: config.resource.url });
      },
    },
    {
      provide: ResolveMcpTenant,
      inject: [GetMe, ResolveTenantAccess],
      useFactory: (me: GetMe, access: ResolveTenantAccess) => new ResolveMcpTenant(me, access),
    },
    {
      provide: MCP_USE_CASES,
      inject: [
        ResolveMcpTenant, ListStores, GetStore, UpdateStore, ListProducts, GetCatalogFacets, GetProduct, CreateProduct, UpdateProduct, ListStoreProducts, ListOrders, GetOrder, MarkOrderPaid, CancelOrder, AddShipment, UpdateShipment, RecordShipmentNote, ListShipmentEvents, ListOrderPayments, ListOrderRefunds, CARRIER_REGISTRY, ListCustomers, GetCustomer, UpdateCustomer, ListOrderRequests, GetOrderRequest, ApproveOrderRequest, RejectOrderRequest, GetStoreTheme, SaveStoreTheme, CreateThemePreview,
      ],
      useFactory: (
        companies: ResolveMcpTenant,
        listStores: ListStores,
        getStore: GetStore,
        updateStore: UpdateStore,
        listProducts: ListProducts,
        getCatalogFacets: GetCatalogFacets,
        getProduct: GetProduct,
        createProduct: CreateProduct,
        updateProduct: UpdateProduct,
        listStoreProducts: ListStoreProducts,
        listOrders: ListOrders,
        getOrder: GetOrder,
        markOrderPaid: MarkOrderPaid,
        cancelOrder: CancelOrder,
        addShipment: AddShipment,
        updateShipment: UpdateShipment,
        recordShipmentNote: RecordShipmentNote,
        listShipmentEvents: ListShipmentEvents,
        listOrderPayments: ListOrderPayments,
        listOrderRefunds: ListOrderRefunds,
        carriers: CarrierRegistry,
        listCustomers: ListCustomers,
        getCustomer: GetCustomer,
        updateCustomer: UpdateCustomer,
        listOrderRequests: ListOrderRequests,
        getOrderRequest: GetOrderRequest,
        approveOrderRequest: ApproveOrderRequest,
        rejectOrderRequest: RejectOrderRequest,
        getTheme: GetStoreTheme,
        saveTheme: SaveStoreTheme,
        previewTheme: CreateThemePreview,
      ): McpUseCases => ({
        companies, listStores, getStore, updateStore, listProducts, getCatalogFacets, getProduct, createProduct, updateProduct, listStoreProducts, listOrders, getOrder, markOrderPaid, cancelOrder, addShipment, updateShipment, recordShipmentNote, listShipmentEvents, listOrderPayments, listOrderRefunds, carriers, listCustomers, getCustomer, updateCustomer, listOrderRequests, getOrderRequest, approveOrderRequest, rejectOrderRequest, getTheme, saveTheme, previewTheme,
      }),
    },
    {
      provide: McpToolService,
      inject: [MCP_USE_CASES, ResolveMcpTenant, RATE_LIMIT_STORE, MetricsService, ENV],
      useFactory: (useCases: McpUseCases, resolver: ResolveMcpTenant, store: RateLimitStore, metrics: MetricsService, env: Env) =>
        new McpToolService({
          tools: buildTools(useCases, { platformDomain: env.PLATFORM_DOMAIN }),
          resolver,
          limits: new StoreMcpRateLimits(store),
          // Tool, company, user, client, duration and outcome: never the arguments, never anything a buyer wrote
          log: (entry) => logger.log({ msg: 'mcp tool call', ...entry }),
          observe: (tool, outcome, seconds) => metrics.observeMcpTool(tool, outcome, seconds),
          onUnexpected: (tool, error) => logger.error(error instanceof Error ? error : `unexpected failure in MCP tool ${tool}`),
          scope: runWithTool,
        }),
    },
    {
      provide: McpHttpGateway,
      inject: [ENV, MCP_TOKEN_VERIFIER, AuthenticateToken, McpToolService, RATE_LIMIT_STORE],
      useFactory: (env: Env, verifier: McpTokenVerifier, users: AuthenticateToken, service: McpToolService, store: RateLimitStore) =>
        new McpHttpGateway(
          mcpHttpConfig(env),
          verifier,
          users,
          service,
          // Cheap, runs before authentication: fail open, the per-user limits are what protect the data
          new RateLimiter(store, { name: 'mcp-http', limit: 600, windowMs: 60_000, onStoreError: 'open' }),
        ),
    },
  ],
})
export class McpModule {}
