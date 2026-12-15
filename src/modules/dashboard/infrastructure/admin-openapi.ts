import { z } from 'zod';
import type { Permission } from '../../../shared/domain/access';
import { routesOf, type ControllerClass, type ControllerRoute } from '../../../shared/infrastructure/http/route-metadata';
import { API_PREFIX } from '../../../shared/infrastructure/http/api-version';
import { AgentsController, ChannelsController, ConversationsController, OrderRequestsController } from '../../assistant/infrastructure/assistant.controllers';
import * as assistantHttp from '../../assistant/infrastructure/assistant.controllers';
import { BillingController } from '../../billing/infrastructure/billing.controllers';
import * as billingHttp from '../../billing/infrastructure/billing.controllers';
import { CatalogController } from '../../catalog/infrastructure/catalog.controller';
import * as catalogHttp from '../../catalog/infrastructure/catalog.controller';
import { CustomersController } from '../../customers/infrastructure/customers.controller';
import * as customersHttp from '../../customers/infrastructure/customers.controller';
import { StoreThemeController } from '../../design/infrastructure/design.controllers';
import * as designHttp from '../../design/infrastructure/design.controllers';
import { AdminController } from '../../admin/infrastructure/admin.controller';
import * as adminHttp from '../../admin/infrastructure/admin.controller';
import { AdminPlansController } from '../../admin/infrastructure/admin-plans.controller';
import * as adminPlansHttp from '../../admin/infrastructure/admin-plans.controller';
import { AdminPlanGrantsController } from '../../admin/infrastructure/admin-plan-grants.controller';
import * as adminPlanGrantsHttp from '../../admin/infrastructure/admin-plan-grants.controller';
import { AdminAnnouncementsController } from '../../admin/infrastructure/admin-announcements.controller';
import * as adminAnnouncementsHttp from '../../admin/infrastructure/admin-announcements.controller';
import { AdminHealthController } from '../../admin/infrastructure/admin-health.controller';
import { INTEGRATION_NAMES, PROBED_INTEGRATIONS } from '../../admin/application/admin-health';
import { AdminInsightsController } from '../../admin/infrastructure/admin-insights.controller';
import * as adminInsightsHttp from '../../admin/infrastructure/admin-insights.controller';
import { AdminSearchController } from '../../admin/infrastructure/admin-search.controller';
import * as adminSearchHttp from '../../admin/infrastructure/admin-search.controller';
import { ADMIN_SEARCH_FIELDS, ADMIN_SEARCH_KINDS } from '../../admin/application/admin-search';
import { AuditLogsController } from '../../audit/infrastructure/audit-logs.controller';
import * as auditHttp from '../../audit/infrastructure/audit-logs.controller';
import { AUDITED_ROUTES } from '../../audit/domain/audit-routes';
import { StoreDomainsController } from '../../domains/infrastructure/domains.controllers';
import * as domainsHttp from '../../domains/infrastructure/domains.controllers';
import { AccountController, TeamController } from '../../identity/infrastructure/identity.controllers';
import * as identityHttp from '../../identity/infrastructure/identity.controllers';
import { CarriersController, OrdersController } from '../../orders/infrastructure/orders.controller';
import * as ordersHttp from '../../orders/infrastructure/orders.controller';
import { ReviewsController } from '../../reviews/infrastructure/reviews.controllers';
import * as reviewsHttp from '../../reviews/infrastructure/reviews.controllers';
import { PaymentCredentialsController } from '../../payments/infrastructure/payment-credentials.controller';
import * as credentialsHttp from '../../payments/infrastructure/payment-credentials.controller';
import { OrderPaymentsController } from '../../payments/infrastructure/payments.controllers';
import * as paymentsHttp from '../../payments/infrastructure/payments.controllers';
import { OrderRefundsController } from '../../payments/infrastructure/refunds.controller';
import * as refundsHttp from '../../payments/infrastructure/refunds.controller';
import { StoreCatalogController } from '../../storefront/infrastructure/storefront.controllers';
import * as storefrontHttp from '../../storefront/infrastructure/storefront.controllers';
import { buildPublicOpenApi } from '../../storefront/infrastructure/public-openapi';
import { StoreUploadsController, uploadRequestBody } from '../../storage/infrastructure/storage.controllers';
import { TenancyController } from '../../tenancy/infrastructure/tenancy.controller';
import * as tenancyHttp from '../../tenancy/infrastructure/tenancy.controller';
import { AiAccessController } from '../../tenancy/infrastructure/ai-access.controller';
import * as aiAccessHttp from '../../tenancy/infrastructure/ai-access.controller';
import { DashboardController } from './dashboard.controller';
import { AnalyticsController } from '../../analytics/infrastructure/analytics.controller';
import * as analyticsHttp from '../../analytics/infrastructure/analytics.controller';

type Json = Record<string, unknown>;

/** Controllers whose routes are the authenticated dashboard API: each must be documented below. */
export const ADMIN_CONTROLLERS: readonly ControllerClass[] = [
  AccountController,
  TeamController,
  TenancyController,
  AiAccessController,
  CatalogController,
  CustomersController,
  OrdersController,
  ReviewsController,
  CarriersController,
  OrderPaymentsController,
  OrderRefundsController,
  PaymentCredentialsController,
  StoreDomainsController,
  StoreCatalogController,
  StoreThemeController,
  StoreUploadsController,
  AgentsController,
  ChannelsController,
  ConversationsController,
  OrderRequestsController,
  BillingController,
  DashboardController,
  AnalyticsController,
  AuditLogsController,
  AdminController,
  AdminPlansController,
  AdminPlanGrantsController,
  AdminAnnouncementsController,
  AdminHealthController,
  AdminInsightsController,
  AdminSearchController,
];

const TAGS = ['Account', 'Team', 'Stores', 'Catalog', 'Customers', 'Orders', 'Payments', 'Domains', 'Storefront', 'Design', 'Uploads', 'WhatsApp', 'Billing', 'Dashboard', 'Audit', 'Admin'] as const;
type Tag = (typeof TAGS)[number];

interface Doc {
  id: string;
  tag: Tag;
  summary: string;
  description?: string;
  body?: z.ZodType;
  query?: z.ZodType;
  /** Success status code; default 200. */
  status?: 200 | 201 | 202 | 204;
  /** JSON Schema of the success body. Omit for 204. */
  response?: Json;
  /** The success body is CSV text, not JSON. */
  csv?: boolean;
  /** The list answers with an `X-Total-Count` header. */
  paginated?: boolean;
  /** Extra remarks on who may call it, when the permission alone does not tell. */
  notes?: string;
  /** Required request headers (besides the authentication ones); `optional` ones may be omitted. */
  headerParams?: { name: string; description: string; optional?: boolean }[];
}

// ------------------------------------------------------------------ schema helpers

const ref = (name: string): Json => ({ $ref: `#/components/schemas/${name}` });
const uuid: Json = { type: 'string', format: 'uuid' };
const dateTime: Json = { type: 'string', format: 'date-time' };
const text: Json = { type: 'string' };
const int: Json = { type: 'integer' };
const bool: Json = { type: 'boolean' };
const nullable = (schema: Json): Json =>
  typeof schema.type === 'string' && !('$ref' in schema) ? { ...schema, type: [schema.type, 'null'] } : { oneOf: [schema, { type: 'null' }] };
const array = (items: Json): Json => ({ type: 'array', items });
const object = (properties: Record<string, Json>, required: string[] = Object.keys(properties)): Json => ({ type: 'object', required, properties });
const enumOf = (...values: string[]): Json => ({ type: 'string', enum: values });

const ROLES = ['owner', 'admin', 'operator', 'support'];

/** The limits of a plan: `null` = unlimited. The monthly ones are counted per calendar month in Brazil (UTC-3). */
const planLimits = (): Json =>
  object({
    stores: nullable(int),
    members: nullable(int),
    channels: { ...nullable(int), description: 'WhatsApp numbers' },
    agents: { ...nullable(int), description: 'AI agents' },
    aiRepliesPerMonth: { ...nullable(int), description: 'Messages the AI agents send per calendar month. Once used up, new conversations go to a person (the staff is warned)' },
  });
const ORDER_STATUSES = ['pending_payment', 'paid', 'in_fulfillment', 'completed', 'cancelled'];
const SHIPMENT_STATUSES = ['pending', 'posted', 'in_transit', 'delivered', 'failed', 'cancelled'];

const agentFunnelCounts: Record<string, Json> = {
  conversations: { ...int, description: 'Conversations started in the period (`created_at`, São Paulo calendar days)' },
  answered: { ...int, description: 'Of those, conversations in which the agent sent at least one message' },
  handedOff: { ...int, description: 'Of those, conversations with a person now (`status` human) or in which staff wrote at least once; not a subset of `answered`' },
  customRequests: { ...int, description: 'Custom order requests (any status) raised in those conversations' },
  quotesApproved: { ...int, description: 'Of the custom requests, the ones staff approved (they became orders)' },
  orders: { ...int, description: 'Orders linked to those conversations (placed by the agent or created from an approved quote); test and cancelled orders are left out' },
  paidOrders: { ...int, description: 'Of those orders, the ones already paid' },
  revenueCents: { ...int, description: 'Total of the paid orders minus what was refunded, in cents' },
  refundedCents: { ...int, description: 'Refunded cents of the paid orders' },
  aiReplies: { ...int, description: 'Messages the agent sent in the period, whenever the conversation started' },
};

const publicSchemas = (buildPublicOpenApi(null) as { components: { schemas: Record<string, Json> } }).components.schemas;

function schemas(): Record<string, Json> {
  return {
    Error: {
      type: 'object',
      required: ['error'],
      properties: {
        error: {
          type: 'object',
          required: ['code', 'message'],
          properties: {
            code: {
              type: 'string',
              enum: [
                'validation_error',
                'unauthenticated',
                'plan_limit_reached',
                'forbidden',
                'not_found',
                'conflict',
                'business_rule_violation',
                'billing_not_configured',
                'refund_not_supported',
                'tenant_suspended',
                'rate_limited',
                'gateway_error',
                'service_unavailable',
                'key_service_unavailable',
                'http_error',
                'internal_error',
              ],
            },
            message: text,
            details: {
              type: 'object',
              description: 'Optional structured data of the error. For `tenant_suspended`: `reason` (text the platform admin wrote, one line, at most 300 characters, shown to the tenant\'s members) and `suspendedAt`.',
              properties: { reason: nullable(text), suspendedAt: nullable(dateTime) },
              additionalProperties: true,
            },
            requestId: { type: 'string', description: 'The `X-Request-Id` of the call: quote it in support requests' },
          },
        },
      },
    },
    ShippingAddress: publicSchemas.ShippingAddress!,
    StoreTheme: publicSchemas.StoreTheme!,
    StoreBanner: object({
      id: text,
      imageUrl: { type: 'string', format: 'uri' },
      mobileImageUrl: nullable({ type: 'string', format: 'uri' }),
      alt: text,
      title: nullable(text),
      text: nullable(text),
      ctaLabel: nullable(text),
      link: { ...nullable(text), description: 'An https address, or an internal page of the store (a path such as `/perfumes`); null: not clickable' },
      tone: enumOf('dark', 'light'),
      position: enumOf('left', 'right'),
      active: { ...bool, description: 'The owner\'s switch: an inactive banner is kept but never shown' },
      startsAt: { ...nullable(dateTime), description: 'Shown from this instant (inclusive); null: right away' },
      endsAt: { ...nullable(dateTime), description: 'Hidden from this instant (exclusive); null: never' },
    }),
    Store: object({
      id: uuid,
      tenantId: uuid,
      name: text,
      slug: text,
      status: enumOf('active', 'suspended'),
      description: nullable(text),
      logoUrl: nullable({ type: 'string', format: 'uri' }),
      banners: { ...array(ref('StoreBanner')), description: 'Banners of the home page in display order (at most 6), with their schedule. Send the complete list to change it. The public profile shows only the active ones inside their schedule' },
      primaryColor: nullable({ type: 'string', pattern: '^#[0-9a-f]{6}$' }),
      contactEmail: nullable({ type: 'string', format: 'email' }),
      contactPhone: nullable(text),
      externalFrontendUrl: { ...nullable(text), description: 'The store\'s own frontend (its main address, an https origin) or null when the platform serves the store. A store with one cannot have custom domains. It may call the public API from a browser, and buyer e-mails and the platform address point to it' },
      allowedOrigins: { ...array(text), description: 'Extra https origins that are also allowed to call the public API (at most 3; only with an `externalFrontendUrl`)' },
      notifyBuyersOnShipment: { ...bool, description: 'E-mail the buyer when a shipment is shipped, delivered or has a problem' },
      notifyBuyersOnRefund: { ...bool, description: 'E-mail the buyer when a refund of their order succeeded (default true)' },
      notifyBuyersWhatsappOnOrder: { ...bool, description: 'WhatsApp the buyer when their order is received, with the payment link when there is one (default false). Needs a phone on the order and a connected channel of the store' },
      notifyBuyersWhatsappOnShipment: { ...bool, description: 'WhatsApp the buyer when a shipment is shipped, delivered or has a problem (default false)' },
      notifyBuyersWhatsappOnRefund: { ...bool, description: 'WhatsApp the buyer when a refund of their order succeeded (default false)' },
      notifyBuyersWhatsappOnUnpaid: { ...bool, description: 'WhatsApp the buyer a reminder (after about 2 hours and again after a day) while an order with a valid payment link stays unpaid (default false). Needs a phone on the order and a connected channel of the store' },
      handoffAlertPhone: { ...nullable(text), description: 'A staff number that gets a WhatsApp message, from the store\'s connected channel, when the agent hands a conversation over to a person. Private: never shown to buyers' },
      notifyBuyersReviewEmail: { ...bool, description: 'E-mail the buyer a request to rate the order a day after it was delivered, and a reminder a few days later if they have not (default true). Only for orders with a buyer e-mail' },
      notifyBuyersReviewWhatsapp: { ...bool, description: 'WhatsApp the buyer the same request and reminder (default false). Needs a phone on the order and a connected channel of the store' },
      paymentsMode: { ...enumOf('test', 'live', 'none'), description: 'Mode of the store\'s payment gateway credentials: `test` = a sandbox key (`sk_test_...`), so new orders are test orders (not revenue, not in the platform fee) and the public store says so; `live` = any other key; `none` = no gateway credentials' },
      theme: { description: 'The saved design (see `StoreTheme`), null for the default look' },
      createdAt: dateTime,
    }),
    Product: object({
      id: uuid,
      tenantId: uuid,
      sku: text,
      name: text,
      description: nullable(text),
      brand: { ...nullable(text), description: 'Brand or manufacturer as typed; filters compare it ignoring case and accents (Lancôme = lancome)' },
      tags: { ...array(text), description: 'Lowercase, unique labels (at most 20)' },
      retailPriceCents: int,
      wholesalePriceCents: nullable(int),
      active: bool,
      imageUrls: array({ type: 'string', format: 'uri' }),
      createdAt: dateTime,
    }),
    CatalogFacets: object({
      brands: { ...array(object({ name: text, productCount: int })), description: 'Brands in use (grouped ignoring case and accents, shown with the most used spelling), most used first' },
      tags: { ...array(object({ name: text, productCount: int })), description: 'Tags in use, most used first' },
    }),
    StoreProduct: object({
      productId: uuid,
      sku: text,
      name: text,
      productActive: bool,
      visible: bool,
      priceCents: nullable(int),
      effectivePriceCents: int,
      position: int,
    }),
    Customer: object({ id: uuid, tenantId: uuid, name: text, phone: nullable(text), email: nullable(text), kind: enumOf('retail', 'wholesale'), erasedAt: { ...nullable(dateTime), description: 'Set once the personal data was erased (LGPD): the customer is then "Cliente removido" and read-only' }, createdAt: dateTime }),
    CustomerDataExport: object({
      generatedAt: dateTime,
      customer: object({ id: uuid, name: text, phone: nullable(text), email: nullable(text), kind: text, createdAt: dateTime }),
      orders: array(
        object({
          id: uuid,
          storeId: uuid,
          status: text,
          isTest: bool,
          totalCents: int,
          refundedCents: int,
          notes: nullable(text),
          shippingAddress: { description: 'The delivery address as stored, or null' },
          createdAt: dateTime,
          paidAt: nullable(dateTime),
          items: array(object({ description: text, quantity: int, unitPriceCents: int })),
          shipments: array(
            object({
              carrier: nullable(text),
              trackingCode: nullable(text),
              status: text,
              estimatedDeliveryDate: nullable(text),
              contactName: nullable(text),
              contactPhone: nullable(text),
              notes: nullable(text),
              events: array(object({ occurredAt: dateTime, status: nullable(text), description: text, location: nullable(text) })),
            }),
          ),
          payments: array(object({ provider: text, status: text, amountCents: int, createdAt: dateTime })),
          refunds: array(object({ status: text, amountCents: int, reason: text, createdAt: dateTime })),
        }),
      ),
      orderRequests: array(object({ createdAt: dateTime, status: text, contactName: nullable(text), items: { description: 'The requested items as typed' }, notes: nullable(text) })),
      conversations: array(
        object({
          startedAt: dateTime,
          contactName: nullable(text),
          messages: array(object({ at: dateTime, direction: enumOf('in', 'out'), sender: enumOf('contact', 'agent', 'staff'), text })),
        }),
      ),
    }),
    CustomerErasure: object({
      customerId: uuid,
      erasedAt: dateTime,
      erased: object({ orders: int, shipments: int, orderRequests: int, conversations: int, messages: int }),
    }),
    OrderItem: object({ id: uuid, productId: nullable(uuid), description: text, quantity: int, unitPriceCents: int }),
    Shipment: object({
      id: uuid,
      carrier: nullable(text),
      carrierCode: nullable({ ...text, description: 'Code from GET /v1/carriers, when the operator picked one' }),
      trackingCode: nullable(text),
      trackingUrl: nullable({ type: 'string', format: 'uri', description: 'Carrier tracking page for the code, when the carrier is known and has one' }),
      status: enumOf(...SHIPMENT_STATUSES),
      estimatedDeliveryDate: nullable({ type: 'string', format: 'date' }),
      contactName: nullable(text),
      contactPhone: nullable(text),
      notes: nullable(text),
      items: array(object({ orderItemId: uuid, quantity: int })),
      createdAt: dateTime,
      updatedAt: dateTime,
    }),
    ShipmentEvent: object({
      id: uuid,
      shipmentId: uuid,
      occurredAt: dateTime,
      status: nullable(enumOf(...SHIPMENT_STATUSES)),
      description: text,
      location: nullable(text),
      source: { ...text, description: '`manual`, `carrier:<code>` (polled) or `webhook:<code>`' },
      externalId: nullable(text),
      visibleToBuyer: { ...bool, description: 'Shown on the buyer\'s order page. Internal notes are `false`.' },
      createdAt: dateTime,
    }),
    Carrier: object({
      code: text,
      displayName: text,
      trackingUrlTemplate: nullable({ ...text, description: 'Deep link with `{code}`, null when there is none' }),
      landingPageUrl: nullable({ type: 'string', format: 'uri' }),
      codePattern: nullable({ ...text, description: 'Regular expression source of a valid (normalized) tracking code; null = no rule' }),
      codeExample: nullable(text),
      capabilities: object({ fetchTrackingEvents: bool, webhook: bool }),
    }),
    Order: object({
      id: uuid,
      tenantId: uuid,
      storeId: uuid,
      customerId: uuid,
      status: enumOf(...ORDER_STATUSES),
      totalCents: int,
      notes: nullable(text),
      shippingAddress: nullable(ref('ShippingAddress')),
      items: array(ref('OrderItem')),
      shipments: array(ref('Shipment')),
      paidAt: nullable(dateTime),
      refundedCents: { ...int, description: 'Money returned to the buyer so far (succeeded refunds); never above `totalCents`' },
      isTest: { ...bool, description: 'Test order: placed while the store\'s gateway key was a sandbox key (decided at creation, never changes). Excluded from revenue, GMV and the platform fee base. Orders created by staff or from order requests are always `false`.' },
      createdAt: dateTime,
      updatedAt: dateTime,
    }),
    OrderReview: object({
      id: uuid,
      storeId: uuid,
      storeName: text,
      orderId: uuid,
      reference: { ...text, description: 'Short order reference shown to the buyer' },
      buyerName: { ...nullable(text), description: 'Null when the buyer\'s personal data was erased' },
      rating: { type: 'integer', minimum: 1, maximum: 5 },
      comment: { ...nullable(text), description: 'Null when the buyer wrote nothing, or when their data was erased' },
      createdAt: dateTime,
      updatedAt: { ...dateTime, description: 'When the buyer last changed the review' },
    }),
    ReviewSummary: object({
      count: int,
      average: { ...nullable({ type: 'number' }), description: 'Mean rating with one decimal; null when there are no reviews' },
      distribution: object({ '1': int, '2': int, '3': int, '4': int, '5': int }),
    }),
    OrderSummary: object({
      id: uuid,
      storeId: uuid,
      storeName: text,
      customerId: uuid,
      customerName: text,
      status: enumOf(...ORDER_STATUSES),
      totalCents: int,
      refundedCents: { ...int, description: 'Money returned to the buyer so far; net = totalCents - refundedCents' },
      paidAt: nullable(dateTime),
      isTest: { ...bool, description: 'Test order (see `Order.isTest`)' },
      createdAt: dateTime,
    }),
    OrderDetail: {
      allOf: [
        ref('Order'),
        object({
          customer: nullable(object({ id: uuid, name: text, phone: nullable(text), email: nullable(text), kind: enumOf('retail', 'wholesale') })),
          store: nullable(object({ id: uuid, name: text, slug: text })),
        }),
      ],
    },
    Payment: object({
      id: uuid,
      tenantId: uuid,
      orderId: uuid,
      storeId: uuid,
      provider: enumOf('pagarme'),
      providerLinkId: nullable(text),
      providerOrderId: nullable(text),
      checkoutUrl: nullable({ type: 'string', format: 'uri' }),
      status: enumOf('pending', 'paid', 'failed', 'canceled', 'refunded', 'partially_refunded'),
      amountCents: int,
      expiresAt: nullable(dateTime),
      createdAt: dateTime,
      updatedAt: dateTime,
    }),
    Refund: object({
      id: uuid,
      orderId: uuid,
      amountCents: int,
      reason: enumOf('customer_request', 'duplicate', 'fraud', 'out_of_stock', 'other'),
      note: nullable(text),
      status: { ...enumOf('pending', 'succeeded', 'failed'), description: '`pending` reserves the amount until the gateway confirms (webhook); `failed` frees it' },
      source: { ...enumOf('gateway', 'manual', 'external'), description: '`gateway` = sent to Pagar.me; `manual` = returned elsewhere and only recorded; `external` = seen at the gateway, not requested through this API' },
      chargeRef: nullable(text),
      gatewayRef: nullable(text),
      failureCode: nullable({ ...text, description: '`refund_not_supported`, `no_refundable_charge`, `gateway_rejected` or `gateway_error`' }),
      failureMessage: nullable(text),
      requestedBy: nullable(uuid),
      createdAt: dateTime,
      updatedAt: dateTime,
    }),
    CredentialStatus: object({
      configured: bool,
      provider: enumOf('pagarme'),
      mode: { ...nullable(enumOf('test', 'live')), description: '`test` for a sandbox key (`sk_test_...`, trimmed, case-sensitive: it is what routes to the Pagar.me sandbox), `live` for anything else; null while not configured. Derived when the keys are saved; the key is never returned.' },
      publicKey: nullable(text),
      webhookUsername: nullable(text),
      updatedAt: nullable(dateTime),
    }),
    SavedCredentials: object({
      storeId: uuid,
      provider: enumOf('pagarme'),
      mode: { ...enumOf('test', 'live'), description: '`test` when the secret key starts with `sk_test_`: the store\'s new orders are then test orders' },
      publicKey: nullable(text),
      webhookUsername: text,
      webhookPassword: { ...text, description: 'Shown only in this response: it cannot be retrieved later' },
      webhookUrl: nullable({ type: 'string', format: 'uri' }),
      updatedAt: dateTime,
    }),
    StoreDomain: object({
      id: uuid,
      tenantId: uuid,
      storeId: uuid,
      hostname: text,
      status: { ...enumOf('pending', 'active', 'failed'), description: '`active` = verified and configured (Vercel serves it with a certificate); `pending` = waiting for the tenant\'s DNS (see `dnsInstructions`); `failed` = the provider refused the domain (see `statusReason`)' },
      statusReason: { ...nullable(text), description: 'Why the domain is not active yet (what is missing or wrong), sanitized; null once active' },
      provider: enumOf('vercel', 'development'),
      providerId: nullable(text),
      dnsInstructions: {
        ...array(
          object({
            type: enumOf('CNAME', 'A', 'TXT'),
            host: { ...text, description: 'Full name of the record to create at the DNS provider' },
            value: text,
            purpose: text,
          }),
        ),
        description:
          'The records the tenant must create, from Vercel\'s recommendations for this hostname: a CNAME for a subdomain, A record(s) for an apex, plus a TXT ownership challenge when the domain is in use on another Vercel account. Refreshed by add and verify; empty for `failed`.',
      },
      verifiedAt: nullable(dateTime),
      createdAt: dateTime,
      updatedAt: dateTime,
    }),
    Agent: object({
      id: uuid,
      tenantId: uuid,
      name: text,
      systemPrompt: text,
      model: nullable(text),
      temperature: { type: 'number' },
      enabledTools: array(enumOf('search_catalog', 'quote_cart', 'create_order', 'get_order_status', 'request_custom_order', 'handoff_to_human')),
      active: bool,
      createdAt: dateTime,
      updatedAt: dateTime,
    }),
    Channel: object({
      id: uuid,
      tenantId: uuid,
      storeId: uuid,
      name: text,
      provider: enumOf('evolution'),
      integration: enumOf('baileys', 'cloud'),
      instanceName: text,
      status: enumOf('created', 'connecting', 'connected', 'disconnected'),
      phoneNumber: nullable(text),
      agentId: nullable(uuid),
      createdAt: dateTime,
      updatedAt: dateTime,
    }),
    ChannelConnection: object({
      status: enumOf('created', 'connecting', 'connected', 'disconnected'),
      qrBase64: nullable({ ...text, description: 'Scan from WhatsApp > Linked devices (Baileys only)' }),
      pairingCode: nullable(text),
    }),
    Conversation: object({
      id: uuid,
      tenantId: uuid,
      channelId: uuid,
      contactPhone: text,
      contactName: nullable(text),
      status: enumOf('ai', 'human', 'closed'),
      lastMessageAt: dateTime,
      createdAt: dateTime,
    }),
    ChatMessage: object({
      id: uuid,
      tenantId: uuid,
      conversationId: uuid,
      direction: enumOf('in', 'out'),
      sender: enumOf('contact', 'agent', 'staff'),
      body: text,
      providerMessageId: nullable(text),
      createdAt: dateTime,
    }),
    OrderRequest: object({
      id: uuid,
      tenantId: uuid,
      storeId: uuid,
      conversationId: nullable(uuid),
      contactPhone: text,
      contactName: nullable(text),
      items: array(object({ description: text, quantity: int, notes: text }, ['description', 'quantity'])),
      notes: nullable(text),
      status: enumOf('pending', 'approved', 'rejected'),
      orderId: nullable(uuid),
      resolvedAt: nullable(dateTime),
      createdAt: dateTime,
    }),
    Me: object({
      user: object({ id: uuid, email: nullable(text), emailVerified: bool, name: nullable(text) }),
      tenants: array(object({ tenantId: uuid, tenantName: text, role: enumOf(...ROLES) })),
    }),
    Tenant: object({ id: uuid, name: text, createdAt: dateTime }),
    Member: object({ id: uuid, tenantId: uuid, userId: uuid, role: enumOf(...ROLES), createdAt: dateTime, email: nullable(text), name: nullable(text) }),
    Invitation: object({ id: uuid, email: text, role: enumOf('admin', 'operator', 'support'), expiresAt: dateTime, createdAt: dateTime }),
    InvitationCreated: {
      allOf: [ref('Invitation'), object({ token: { ...text, description: 'Single-use invitation token, returned only here (it is also e-mailed)' } })],
    },
    BillingPlan: object({
      key: text,
      name: text,
      description: nullable(text),
      monthlyPriceCents: { ...int, description: 'What a NEW subscriber pays. For the tenant\'s own `currentPlan` it is the price the tenant actually subscribed to (a retired, grandfathered price stays as it was). 0 for the default plan.' },
      feeBps: { ...int, description: 'Revenue fee in basis points (100 = 1%)' },
      limits: planLimits(),
      trialDays: { ...int, description: 'Trial of the tenant\'s first subscription (Stripe Checkout)' },
      purchasable: bool,
    }),
    BillingOverview: object({
      enabled: bool,
      plans: array(ref('BillingPlan')),
      currentPlan: { ...ref('BillingPlan'), description: 'The plan the tenant gets right now: an active plan grant first, then the entitled subscription, then the default plan' },
      planSource: { ...enumOf('grant', 'subscription', 'default'), description: 'Where `currentPlan` comes from. `grant`: given by the platform without payment (see `grant`)' },
      grant: { ...nullable(object({ planKey: text, startsAt: dateTime, expiresAt: { ...nullable(dateTime), description: 'null = until the platform revokes it' } })), description: 'The active plan grant, when it decides `currentPlan`. A grant does not change the Stripe subscription; without one there is no invoice, so no revenue fee' },
      subscription: nullable(
        object({ status: text, planKey: nullable(text), startedAt: nullable(dateTime), currentPeriodEnd: nullable(dateTime), cancelAtPeriodEnd: bool }),
      ),
      usage: object({
        stores: int,
        members: { ...int, description: 'Members plus pending invitations' },
        channels: int,
        agents: int,
        aiReplies: { ...int, description: 'Messages the AI agents sent in the current month (`monthlyPeriod`)' },
      }),
      monthlyPeriod: { ...object({ start: dateTime, end: dateTime }), description: 'The calendar month (Brazil, UTC-3) the monthly limit `aiRepliesPerMonth` counts in' },
      upcomingFee: { ...nullable(object({ periodStart: dateTime, revenueCents: int, feeBps: int, estimatedFeeCents: int, renewsAt: nullable(dateTime) })), description: 'Only with an entitled Stripe subscription; `feeBps` is the subscription plan\'s (a plan grant does not change it)' },
    }),
    FeePeriod: object({
      id: uuid,
      tenantId: uuid,
      stripeInvoiceId: text,
      kind: enumOf('renewal', 'final'),
      periodStart: dateTime,
      periodEnd: dateTime,
      revenueCents: int,
      feeBps: int,
      feeCents: int,
      currency: nullable(text),
      status: enumOf('invoiced', 'paid', 'waived'),
      stripeInvoiceItemId: nullable(text),
      createdAt: dateTime,
      updatedAt: dateTime,
    }),
    RedirectUrl: object({ url: { type: 'string', format: 'uri' } }),
    DashboardSummary: object({
      orders: object({
        byStatus: { ...object(Object.fromEntries(ORDER_STATUSES.map((status) => [status, int]))), description: 'Live orders only (test orders are not counted)' },
        awaitingShipment: { ...int, description: 'Paid live orders that still have something to ship or deliver' },
        testOrders: { ...int, description: 'Orders placed while a store was in test mode, all statuses: shown apart and never part of the figures above or of revenue' },
      }),
      revenue: { ...object({ todayCents: int, monthCents: int, previousMonthCents: int }), description: 'Live orders only, net of refunds; test orders never count' },
      pendingOrderRequests: int,
      conversationsWithStaff: int,
    }),
    AgentFunnelCounts: object(agentFunnelCounts),
    AgentFunnelAgent: object({
      agentId: { ...nullable(uuid), description: 'null groups the conversations of channels without an agent' },
      name: { ...text, description: '"Sem agente" when there is no agent' },
      ...agentFunnelCounts,
    }),
    AgentFunnel: object({
      from: { ...text, format: 'date', description: 'First day of the period (São Paulo calendar)' },
      to: { ...text, format: 'date', description: 'Last day of the period, included' },
      agents: { ...array(ref('AgentFunnelAgent')), description: 'Agents with conversations started or replies sent in the period, most conversations first' },
      total: ref('AgentFunnelCounts'),
    }),
    StoreThemeState: object({ theme: nullable(ref('StoreTheme')) }),
    AiAccess: object({
      enabled: { ...bool, description: 'Whether AI clients may act for the company (default false)' },
      updatedAt: nullable(dateTime),
      mcp: object({
        available: { ...bool, description: 'The platform-wide MCP switch (`MCP_ENABLED`)' },
        url: nullable({ type: 'string', format: 'uri', description: 'The address AI clients connect to (the MCP resource URL); null while the MCP server is off' }),
      }),
    }),
    AuditLog: object({
      id: uuid,
      storeId: nullable(uuid),
      occurredAt: dateTime,
      actorType: { ...enumOf('user', 'platform_admin', 'system', 'webhook', 'mcp'), description: '`user`: a team member; `platform_admin`: the platform\'s staff; `webhook`: a provider callback (Pagar.me, Stripe, a carrier); `system`: a job; `mcp`: an AI client acting for a signed-in user through the MCP server (`actorId` is the Clerk user id, `actorLabel` reads `<masked e-mail> via <client id>`)' },
      actorId: nullable({ ...text, description: 'User id, Clerk id of the admin, or the provider/source name' }),
      actorLabel: nullable({ ...text, description: 'Name (or masked e-mail) of the actor when it happened' }),
      action: { ...text, description: 'Dotted name such as `order.refund.requested` (filter by prefix: `order.`)' },
      entityType: text,
      entityId: nullable(text),
      summary: text,
      changes: {
        type: ['object', 'null'],
        description:
          'Field-level changes of the entity, only for allowlisted non-sensitive fields (never secrets, credentials, tokens or message bodies). Each key is a field name holding `{ before, after }`: updates carry both sides and only the fields that changed; creates carry only `after`; deletes only `before`. Values are scalars (or short arrays of them); text longer than 200 characters is cut and flagged `truncated: true`, and long free-text fields (agent `systemPrompt`, `description`) keep no text at all when they do not fit, only `{ "truncated": true }`. `redactedFields` lists, by name only, fields that changed but are personal or not allowlisted (e.g. `contactEmail`, `shippingAddress`, `notes`).',
        properties: { redactedFields: { type: 'array', items: text, description: 'Names of changed fields whose values are deliberately not recorded' } },
        additionalProperties: object({ before: { description: 'Value before the change (absent on creates)' }, after: { description: 'Value after the change (absent on deletes)' }, truncated: { type: 'boolean', description: 'The value was cut to the length cap or omitted for being long' } }, []),
        example: { name: { before: 'Loja', after: 'Loja Nova' }, redactedFields: ['contactEmail'] },
      },
      requestId: nullable(text),
      ip: nullable(text),
      userAgent: nullable(text),
    }),
    AdminAuditLog: { allOf: [ref('AuditLog'), object({ tenantId: nullable(uuid) })] },
    AdminOverview: object({
      generatedAt: dateTime,
      tenants: object({
        total: int,
        byStatus: object({ active: int, suspended: int }),
        byPlan: array(object({ planKey: text, planName: text, count: int })),
      }),
      mrrCents: { ...int, description: 'Sum of the monthly price of every `active` subscription (an estimate; trials and past-due are not counted)' },
      gmv30dCents: { ...int, description: 'Paid live orders of the last 30 days across tenants, net of refunds; test orders are excluded' },
      feesInvoiced30dCents: int,
      orders: { ...object({ last24h: int, last7d: int, testLast7d: int }), description: 'Live orders created in the last 24 h / 7 d; `testLast7d` counts test orders of the last 7 days separately' },
      aiJobs: object({ dead: int, failed: int }),
      domains: object({ pending: int, failed: int }),
      feePeriodsOverdue: { ...int, description: 'Fee periods still `invoiced` more than 14 days after they ended (there is no `failed` status)' },
    }),
    AdminTenantRow: object({
      id: uuid,
      name: text,
      status: enumOf('active', 'suspended'),
      planKey: { ...text, description: 'The effective plan: an active plan grant, else the entitled subscription\'s plan, else the default plan' },
      planName: text,
      planSource: enumOf('grant', 'subscription', 'default'),
      grantExpiresAt: { ...nullable(dateTime), description: 'Expiry of the active plan grant; null without a grant or when it never expires' },
      subscriptionStatus: text,
      stores: int,
      members: int,
      createdAt: dateTime,
      lastActivityAt: nullable(dateTime),
    }),
    AdminTenantDetail: object({
      tenant: object({ id: uuid, name: text, status: enumOf('active', 'suspended'), createdAt: dateTime, suspendedReason: nullable(text), suspendedAt: nullable(dateTime), suspendedBy: nullable(text) }),
      members: array(object({ userId: uuid, role: enumOf(...ROLES), email: nullable(text), name: nullable(text), joinedAt: dateTime })),
      stores: array(object({ id: uuid, name: text, slug: text, status: enumOf('active', 'suspended'), createdAt: dateTime, paymentsMode: enumOf('test', 'live', 'none'), testOrders: int, domains: array(object({ hostname: text, status: enumOf('pending', 'active', 'failed') })) })),
      subscription: nullable(object({ status: text, planKey: nullable(text), currentPeriodEnd: nullable(dateTime), cancelAtPeriodEnd: bool })),
      plan: { ...object({ key: text, name: text, source: enumOf('grant', 'subscription', 'default') }), description: 'The effective plan; the `usage` limits are its limits' },
      planGrant: { ...nullable(object({ id: uuid, planKey: text, planName: text, reason: text, grantedBy: { ...text, description: 'Clerk user id of the platform admin' }, startsAt: dateTime, expiresAt: nullable(dateTime), createdAt: dateTime })), description: 'The active plan grant, when there is one' },
      usage: object({
        stores: object({ used: int, limit: nullable(int) }),
        members: object({ used: { ...int, description: 'Members plus pending invitations' }, limit: nullable(int) }),
        channels: object({ used: int, limit: nullable(int) }),
        agents: object({ used: int, limit: nullable(int) }),
        aiReplies: object({ used: { ...int, description: 'This calendar month (Brazil, UTC-3)' }, limit: nullable(int) }),
      }),
      gmvByMonth: { ...array(object({ month: { ...text, description: 'YYYY-MM' }, gmvCents: int, orders: int })), description: 'Live orders only' },
      testOrders: { ...int, description: 'Orders placed while any of the tenant\'s stores was in test mode (also per store in `stores[].testOrders`)' },
      lastActivityAt: nullable(dateTime),
      aiJobs: { type: 'object', additionalProperties: int, description: 'AI jobs of the tenant by status' },
      recentAudit: array(ref('AdminAuditLog')),
    }),
    AdminPlanGrant: object({
      id: uuid,
      planKey: text,
      planName: { ...text, description: 'The plan\'s current name' },
      reason: text,
      grantedBy: { ...text, description: 'Clerk user id of the platform admin' },
      startsAt: dateTime,
      expiresAt: { ...nullable(dateTime), description: 'null = until revoked' },
      revokedAt: { ...nullable(dateTime), description: 'Also set when a newer grant replaced this one' },
      revokedBy: nullable(text),
      createdAt: dateTime,
      status: { ...enumOf('scheduled', 'active', 'expired', 'revoked'), description: '`expired` when the expiry came first (even if a newer grant closed it later)' },
    }),
    AdminTenantPlanGrants: object({ active: nullable(ref('AdminPlanGrant')), history: { ...array(ref('AdminPlanGrant')), description: 'Newest first, at most 50, the active one included' } }),
    AdminTenantSuspension: object({ id: uuid, status: enumOf('active', 'suspended') }),
    AdminTenantDeletion: object({
      tenantId: uuid,
      tenantName: { ...text, description: 'Kept after the deletion: the platform-level record of which company was deleted' },
      requestedBy: { ...text, description: 'Clerk user id of the platform admin who asked' },
      status: { ...enumOf('running', 'failed', 'completed'), description: '`failed`: a step failed (see `lastError`); `POST .../delete` again resumes from that step' },
      steps: {
        ...array(object({ key: enumOf('billing', 'secrets', 'whatsapp', 'domains', 'storage', 'data'), done: bool })),
        description: 'In order: cancel the Stripe subscription and settle the last revenue fee; delete gateway/carrier credentials and WhatsApp instance tokens; delete the WhatsApp (Evolution) instances; remove the custom domains from Vercel; delete the uploaded files; delete every row of the tenant, its audit entries and the tenant itself (one transaction)',
      },
      completedSteps: array(enumOf('billing', 'secrets', 'whatsapp', 'domains', 'storage', 'data')),
      report: { type: 'object', additionalProperties: { type: ['integer', 'string'] }, description: 'Counts per step (`secrets`, `whatsappInstances`, `customDomains`, `storageObjects`, `rows`, `auditEntries`) and `subscription` (`none`, `canceled`, `billing_not_configured`). No personal data' },
      lastError: nullable(text),
      attempts: int,
      requestedAt: dateTime,
      updatedAt: dateTime,
      completedAt: nullable(dateTime),
      resumable: { ...bool, description: '`failed`, or `running` without progress for 15 minutes (interrupted): `POST .../delete` resumes it' },
    }),
    AdminAiJob: object({ id: uuid, tenantId: uuid, conversationId: uuid, status: text, attempts: int, maxAttempts: int, lastError: nullable(text), updatedAt: dateTime }),
    AdminDomain: object({ id: uuid, tenantId: uuid, storeId: uuid, hostname: text, status: enumOf('pending', 'active', 'failed'), lastError: nullable(text), updatedAt: dateTime }),
    AdminChannel: object({
      id: uuid,
      tenant: object({ id: uuid, name: text }),
      store: object({ id: uuid, name: text, slug: text }),
      name: text,
      integration: enumOf('baileys', 'cloud'),
      status: { ...enumOf('created', 'connecting', 'connected', 'disconnected'), description: 'As last stored from the WhatsApp provider\'s events (not re-checked live)' },
      phoneNumber: { ...nullable(text), description: 'The channel\'s own WhatsApp number, when known. Contact numbers are never listed.' },
      createdAt: dateTime,
      agent: nullable(object({ id: uuid, name: text, active: bool })),
      lastInboundAt: { ...nullable(dateTime), description: 'Last message received from a contact' },
      lastOutboundAt: { ...nullable(dateTime), description: 'Last message sent by the agent or the staff' },
      humanConversations: { ...int, description: 'Conversations waiting for a person (status `human`)' },
      unansweredConversations: { ...int, description: 'Agent-handled conversations whose last contact message (last 24 h) has had no reply for more than 15 minutes' },
      attention: bool,
      attentionReasons: { ...array(enumOf('disconnected', 'no_agent', 'agent_inactive', 'agent_not_answering')), description: 'Most severe first; empty when the channel is fine' },
    }),
    AdminAiUsageRow: object({
      tenant: object({ id: uuid, name: text, status: enumOf('active', 'suspended') }),
      plan: { ...object({ key: text, name: text }), description: 'The tenant\'s plan today, also for past months (plan history is not kept)' },
      aiReplies: object({ used: int, limit: { ...nullable(int), description: 'null = unlimited' }, percentUsed: { ...nullable(int), description: 'Floored whole percent of the limit; null when unlimited' } }),
      aiJobs: { ...object({ dead: int, failed: int }), description: 'AI jobs that ended dead/failed (last updated) in the month' },
      estimatedCostCents: { ...int, description: 'ESTIMATE: aiReplies x unitCostCents.aiReply' },
    }),
    AdminAiUsage: object({
      month: { ...text, description: 'YYYY-MM (Brazil, UTC-3)' },
      periodStart: dateTime,
      periodEnd: dateTime,
      unitCostCents: { ...object({ aiReply: int }), description: 'Assumed unit cost behind the estimate (BRL cents)' },
      totals: object({ tenants: int, aiReplies: int, aiJobsDead: int, aiJobsFailed: int, estimatedCostCents: int }),
      items: array(ref('AdminAiUsageRow')),
    }),
    AdminFeePeriod: object({ id: uuid, tenantId: uuid, kind: enumOf('renewal', 'final'), periodStart: dateTime, periodEnd: dateTime, revenueCents: int, feeCents: int, status: enumOf('invoiced', 'paid', 'waived'), createdAt: dateTime }),
    AdminRefund: object({
      id: uuid,
      tenantId: uuid,
      orderId: uuid,
      amountCents: int,
      reason: enumOf('customer_request', 'duplicate', 'fraud', 'out_of_stock', 'other'),
      status: enumOf('pending', 'succeeded', 'failed'),
      source: enumOf('gateway', 'manual', 'external'),
      chargeRef: nullable(text),
      gatewayRef: nullable(text),
      failureCode: nullable(text),
      createdAt: dateTime,
      updatedAt: dateTime,
      resolvable: { ...bool, description: '`pending` and requested more than 15 minutes ago: `POST /v1/admin/refunds/{refundId}/resolve` accepts it' },
    }),
    AdminResolvedRefund: { allOf: [ref('Refund'), object({ tenantId: uuid })] },
    AdminSearchResult: object({
      kind: enumOf(...ADMIN_SEARCH_KINDS),
      label: { ...text, description: 'Tenant or store name, hostname or origin, `Name <e-mail>` of a member, order id' },
      detail: { ...nullable(text), description: 'The member\'s role, the domain\'s or the order\'s status' },
      tenant: object({ id: uuid, name: text, status: enumOf('active', 'suspended') }),
      store: nullable(object({ id: uuid, name: text, slug: { ...text, description: 'Current slug' } })),
      matched: object({ field: enumOf(...ADMIN_SEARCH_FIELDS), value: text, exact: { ...bool, description: 'Case-insensitive equality (hostnames also ignoring the URL scheme and path)' } }),
    }),
    AdminSearch: object({ query: { ...text, description: 'The normalized query (trimmed, lower-case)' }, results: array(ref('AdminSearchResult')) }),
    AdminPlanPrice: object({
      id: uuid,
      stripePriceId: text,
      amountCents: int,
      status: enumOf('current', 'retired'),
      createdAt: dateTime,
      subscribers: { ...int, description: 'Entitled subscriptions (trialing, active, past_due) paying this price' },
    }),
    AdminPlan: object({
      id: uuid,
      key: { ...text, description: 'Immutable slug; also what subscriptions store as `planKey`' },
      name: text,
      description: nullable(text),
      feeBps: { ...int, description: 'Read at each renewal invoice: an edit applies from the next invoice of every subscriber' },
      limits: { ...planLimits(), description: '`null` = unlimited. Lowering a limit below current usage deletes nothing: it only blocks new additions. Every limit must be sent, so an omission can never become "unlimited"' },
      trialDays: { ...int, description: 'Trial of a tenant\'s first subscription' },
      isDefault: { ...bool, description: 'The plan of tenants without a paid subscription: exactly one, never priced, never archived' },
      status: enumOf('active', 'archived'),
      sortOrder: int,
      stripeProductId: nullable(text),
      prices: { ...array(ref('AdminPlanPrice')), description: 'Current price first, then retired ones (they keep serving grandfathered subscribers)' },
      subscribers: { ...nullable(int), description: 'Entitled subscriptions on the plan; null for the default plan' },
    }),
    AdminPlanPriceChange: object({
      plan: ref('AdminPlan'),
      subscribersOnRetiredPrices: { ...int, description: 'Subscribers still paying a retired (grandfathered) price' },
      portalSync: { ...enumOf('done', 'manual'), description: '`done`: the new price was added to the Stripe Billing Portal\'s allowed subscription updates. `manual`: add it in the Stripe dashboard (Billing > Customer portal > Subscriptions > Customers can switch plans)' },
    }),
    AdminAnnouncement: object({
      id: uuid,
      subject: text,
      body: { ...text, description: 'Plain text with a few markdown-lite rules: blank lines separate paragraphs, `- ` lines are bullets, a `# ` line is a heading, `**bold**`, bare http(s) URLs become links. Everything else is escaped' },
      audience: { ...enumOf('all_active', 'plan', 'tenants'), description: '`all_active`: every active company; `plan`: companies whose effective plan is in `planKeys`; `tenants`: the companies in `tenantIds`' },
      planKeys: array(text),
      tenantIds: array(uuid),
      recipientRoles: { ...enumOf('owners', 'owners_admins'), description: 'Who in each company: owners only, or owners and admins' },
      includeSuspended: { ...bool, description: 'Suspended companies are excluded unless this is true (`plan` and `tenants` only)' },
      status: { ...enumOf('draft', 'sending', 'sent', 'failed'), description: '`failed`: nothing could be delivered; `sent` may still have some failed deliveries (`counts.failed`)' },
      createdBy: { ...text, description: 'Clerk user id of the admin who wrote it' },
      sendRequestedAt: nullable(dateTime),
      sentAt: { ...nullable(dateTime), description: 'When the last delivery finished' },
      createdAt: dateTime,
      updatedAt: dateTime,
      counts: object({ recipients: int, sent: int, failed: int, pending: int }),
    }),
    AdminAnnouncementDetail: {
      allOf: [
        ref('AdminAnnouncement'),
        object({
          audienceSize: { ...nullable(object({ companies: int, emails: int })), description: 'Drafts only: who would receive it right now (send it with `expectedRecipients = emails`)' },
          failures: {
            ...array(object({ tenantId: uuid, tenantName: nullable(text), email: text, status: enumOf('pending', 'failed'), attempts: int, error: nullable(text), updatedAt: dateTime })),
            description: 'Up to 100 failed deliveries (and pending ones that already failed an attempt and will be retried), most recent first',
          },
        }),
      ],
    },
    AdminAnnouncementPreview: object({ subject: text, html: text, text }),
    AdminAnnouncementTest: object({ sentTo: { ...text, description: 'The calling admin\'s own e-mail' } }),
    AdminIntegrationHealth: object({
      name: enumOf(...INTEGRATION_NAMES),
      configured: bool,
      state: { ...enumOf('ok', 'failing', 'down', 'disabled', 'unknown'), description: '`failing`: the last call this API process made failed (no success since); `down`: checked right now and unreachable; `unknown`: configured but not called since the process started (or never checked)' },
      observed: { ...bool, description: 'The state comes from real calls (or a live check), not only from the configuration' },
      details: { type: 'object', additionalProperties: { type: ['string', 'number', 'boolean', 'null'] }, description: 'Configuration facts only (hosts, model ids, provider names, switches); never a secret' },
      lastSuccessAt: nullable(dateTime),
      lastFailureAt: nullable(dateTime),
      lastError: { ...nullable(text), description: 'Scrubbed of secrets, e-mail addresses and phone numbers; at most ~300 characters' },
      consecutiveFailures: int,
    }),
    AdminHealth: object({
      generatedAt: dateTime,
      status: enumOf('ok', 'degraded', 'down'),
      reasons: array(object({
        code: enumOf('database_unreachable', 'migrations_pending', 'signals_unavailable', 'redis_unreachable', 'integration_failing', 'mcp_unreachable', 'ai_jobs_dead'),
        severity: enumOf('degraded', 'down'),
        integration: nullable(enumOf(...INTEGRATION_NAMES)),
        message: text,
      })),
      api: object({ version: { ...text, description: 'package.json version of the running API' }, nodeVersion: text, environment: text, startedAt: dateTime, uptimeSeconds: int }),
      migrations: nullable(object({ applied: int, available: { ...int, description: 'Migration files shipped with this build' }, pending: array(text) })),
      mcpServer: object({ configured: bool, reachable: nullable(bool), version: { ...nullable(text), description: 'Only when the MCP server reports it on /health' } }),
      integrations: array(ref('AdminIntegrationHealth')),
      aiJobs: nullable(object({
        dead24h: int,
        failed24h: int,
        retrying: { ...int, description: 'Queued jobs whose previous attempt failed (waiting for their backoff)' },
        latestError: nullable(object({ message: text, at: dateTime })),
      })),
      domains: nullable(object({ failed: int })),
      feePeriodsOverdue: nullable(int),
    }),
    AdminIntegrationCheck: object({ integration: enumOf(...PROBED_INTEGRATIONS), ok: bool, detail: text, latencyMs: int, checkedAt: dateTime }),
    ThemePreview: object({ token: text, expiresAt: dateTime, theme: ref('StoreTheme'), slug: text }),
    UploadTicket: object({
      uploadUrl: { type: 'string', format: 'uri', description: 'PUT the file here' },
      method: enumOf('PUT'),
      headers: { type: 'object', additionalProperties: text, description: 'Send exactly these headers with the upload' },
      publicUrl: { type: 'string', format: 'uri', description: 'Save this URL (product `imageUrls`, store `logoUrl`) once the upload succeeded' },
      expiresAt: dateTime,
      maxBytes: int,
    }),
  };
}

// ------------------------------------------------------------------ operations

const list = (schema: string): Json => array(ref(schema));

/** Documentation of every authenticated operation, keyed by `METHOD /v1/path/{param}`. */
export const ADMIN_OPERATIONS: Record<string, Doc> = {
  'GET /v1/me': { id: 'getMe', tag: 'Account', summary: 'The signed-in user and the tenants they belong to', response: ref('Me'), notes: 'Needs a valid session only (no `x-tenant-id`).' },
  'POST /v1/onboarding/tenants': { id: 'createTenant', tag: 'Account', summary: 'Create a tenant (the caller becomes its owner)', body: identityHttp.nameBody, status: 201, response: ref('Tenant'), notes: 'Needs a valid session only. A user can own a limited number of tenants.' },
  'POST /v1/invitations/accept': { id: 'acceptInvitation', tag: 'Account', summary: 'Accept a team invitation', body: identityHttp.acceptBody, response: object({ tenantId: uuid, role: enumOf(...ROLES) }), notes: 'Needs a valid session only.' },

  'GET /v1/team/members': { id: 'listMembers', tag: 'Team', summary: 'Members of the tenant', response: list('Member') },
  'PATCH /v1/team/members/{membershipId}': { id: 'changeMemberRole', tag: 'Team', summary: 'Change a member\'s role', body: identityHttp.roleBody, response: object({ id: uuid, role: enumOf(...ROLES) }) },
  'DELETE /v1/team/members/{membershipId}': { id: 'removeMember', tag: 'Team', summary: 'Remove a member (or leave the tenant)', status: 204, notes: 'Any member may remove themselves; removing someone else needs `team:manage` (checked in the use case). A tenant always keeps one owner.' },
  'GET /v1/team/invitations': { id: 'listInvitations', tag: 'Team', summary: 'Pending invitations', response: list('Invitation') },
  'POST /v1/team/invitations': { id: 'inviteMember', tag: 'Team', summary: 'Invite someone by e-mail', body: identityHttp.inviteBody, status: 201, response: ref('InvitationCreated') },
  'DELETE /v1/team/invitations/{invitationId}': { id: 'revokeInvitation', tag: 'Team', summary: 'Revoke a pending invitation', status: 204 },

  'GET /v1/stores': { id: 'listStores', tag: 'Stores', summary: 'Stores of the tenant', response: list('Store') },
  'POST /v1/stores': { id: 'createStore', tag: 'Stores', summary: 'Create a store', body: tenancyHttp.createStoreBody, status: 201, response: ref('Store'), notes: 'Subject to the plan\'s store limit (402 `plan_limit_reached`).' },
  'GET /v1/stores/{storeId}': { id: 'getStore', tag: 'Stores', summary: 'One store with its settings', response: ref('Store') },
  'PATCH /v1/stores/{storeId}': {
    id: 'updateStore',
    tag: 'Stores',
    summary: 'Update a store and its settings',
    description:
      'Partial update. `logoUrl` accepts any https URL or an image uploaded through `POST /v1/stores/{storeId}/uploads` (which must belong to this tenant). `notifyBuyersOnShipment` and `notifyBuyersOnRefund` turn the buyer e-mails on shipment changes / refunds on or off; `notifyBuyersWhatsappOnOrder`, `notifyBuyersWhatsappOnShipment` and `notifyBuyersWhatsappOnRefund` (off by default) do the same for WhatsApp messages sent from the store\'s connected channel to the order\'s phone, once per event. Changing `slug` keeps the old one reserved so old links redirect.',
    body: tenancyHttp.updateStoreBody,
    response: ref('Store'),
  },
  'POST /v1/stores/{storeId}/uploads': {
    id: 'createUpload',
    tag: 'Uploads',
    summary: 'Get a signed URL to upload one image',
    description:
      'Returns a short-lived URL: `PUT` the file to `uploadUrl` with exactly the returned `headers`, then save `publicUrl` in a product\'s `imageUrls` or the store\'s `logoUrl`. JPEG, PNG, WebP and AVIF only (no SVG), up to `maxBytes`. The key is `<tenant>/<store>/<purpose>/<uuid>.<ext>`. Rate limited per store (429 with `Retry-After`); 503 when no storage is configured.',
    body: uploadRequestBody,
    status: 201,
    response: ref('UploadTicket'),
  },

  'GET /v1/tenants/{tenantId}/ai-access': {
    id: 'getAiAccess',
    tag: 'Account',
    summary: 'Whether AI clients may act for the company (owner only)',
    description:
      'AI clients (Claude, Cursor, VS Code...) connect to the authenticated MCP server at `mcp.url` and sign in with their own Clerk account; they act with that user\'s role in the company, but only while the owner has switched this on (default off). `{tenantId}` must be the tenant of `x-tenant-id` (404 otherwise). `mcp.available` is false (and `mcp.url` null) while the platform has the MCP server switched off (`MCP_ENABLED`).',
    response: ref('AiAccess'),
    notes: 'Needs `ai_access:manage`: owner only.',
  },
  'PATCH /v1/tenants/{tenantId}/ai-access': {
    id: 'setAiAccess',
    tag: 'Account',
    summary: 'Turn AI access on or off for the company (owner only)',
    description: 'Takes effect on the next tool call of every connected AI client. Audited (`tenant.ai_access_changed`, before and after).',
    body: aiAccessHttp.aiAccessBody,
    response: ref('AiAccess'),
  },
  'POST /v1/products': { id: 'createProduct', tag: 'Catalog', summary: 'Create a product', body: catalogHttp.createProductBody, status: 201, response: ref('Product') },
  'GET /v1/products': {
    id: 'listProducts',
    tag: 'Catalog',
    summary: 'List products',
    description: '`q` matches name, sku or brand; `brand` matches the whole brand ignoring case and accents (name and brand in `q` too); `tag` (repeatable) requires every tag.',
    query: catalogHttp.listQuery,
    response: list('Product'),
    paginated: true,
  },
  'GET /v1/products/facets': {
    id: 'listCatalogFacets',
    tag: 'Catalog',
    summary: 'Brands and tags used in the catalog',
    description: 'For suggestions in the product form and catalog filters. Counts include inactive products; at most 200 of each.',
    response: ref('CatalogFacets'),
  },
  'GET /v1/products/{productId}': { id: 'getProduct', tag: 'Catalog', summary: 'One product', response: ref('Product') },
  'PATCH /v1/products/{productId}': {
    id: 'updateProduct',
    tag: 'Catalog',
    summary: 'Update a product',
    description: '`imageUrls` accepts https URLs or images uploaded to this platform\'s storage by this tenant. Prices on past orders never change.',
    body: catalogHttp.updateProductBody,
    response: ref('Product'),
  },

  'POST /v1/customers': { id: 'createCustomer', tag: 'Customers', summary: 'Create a customer', body: customersHttp.createCustomerBody, status: 201, response: ref('Customer') },
  'GET /v1/customers': { id: 'listCustomers', tag: 'Customers', summary: 'List customers', query: customersHttp.listQuery, response: list('Customer'), paginated: true },
  'GET /v1/customers/{customerId}': { id: 'getCustomer', tag: 'Customers', summary: 'One customer', response: ref('Customer') },
  'PATCH /v1/customers/{customerId}': { id: 'updateCustomer', tag: 'Customers', summary: 'Update a customer', body: customersHttp.updateCustomerBody, response: ref('Customer') },
  'GET /v1/customers/{customerId}/export': {
    id: 'exportCustomerData',
    tag: 'Customers',
    summary: 'Export everything held about a customer (LGPD)',
    description:
      'A JSON file (`Content-Disposition: attachment`, never cached) with the customer, every order (items, delivery address, notes, shipments with their buyer-visible events, payments, refunds), the custom order requests and the WhatsApp conversations with the customer\'s number (matched by the last 10 digits of the phone) with every message. Meant to be handed to the data subject on request (LGPD art. 18, II). Audited (`customer.exported`, counts only, never the data). `422` for a customer whose data was already erased.',
    response: ref('CustomerDataExport'),
    notes: 'Needs `privacy:manage` (owner, admin).',
  },
  'POST /v1/customers/{customerId}/erase': {
    id: 'eraseCustomerData',
    tag: 'Customers',
    summary: 'Erase the personal data of a customer (LGPD, irreversible)',
    description:
      'The customer\'s buyer asked to be forgotten (LGPD art. 18, VI). `confirmName` must be the customer\'s exact name (400 otherwise). Refused with `422` while the customer has orders in progress (waiting for payment or being fulfilled) or when the data was already erased. Orders and payments are **kept**, anonymized, for the company\'s fiscal and legal obligations: the customer becomes "Cliente removido" (no phone, no e-mail, `erasedAt` set, read-only), and the delivery address, order notes, shipment contact and notes, manual shipment timeline notes and the order tracking link are cleared; the WhatsApp conversations with the number (all messages and queued AI turns) are deleted and the custom order requests lose the name, phone and notes. One transaction, audited (`customer.erased`, counts only). Data held by third parties (the payment gateway, WhatsApp itself, e-mail providers) is not touched.',
    body: customersHttp.eraseCustomerBody,
    response: ref('CustomerErasure'),
    notes: 'Needs `privacy:manage` (owner, admin).',
  },

  'POST /v1/orders': { id: 'createOrder', tag: 'Orders', summary: 'Create an order', body: ordersHttp.createOrderBody, status: 201, response: ref('Order') },
  'GET /v1/orders': { id: 'listOrders', tag: 'Orders', summary: 'List orders, newest first', description: 'Query `test` filters test orders: `all` (default, nothing disappears), `exclude` or `only`; `X-Total-Count` follows the filter.', query: ordersHttp.listQuery, response: list('OrderSummary'), paginated: true },
  'GET /v1/orders/{orderId}': { id: 'getOrder', tag: 'Orders', summary: 'One order with its customer and store', response: ref('OrderDetail') },
  'GET /v1/reviews': {
    id: 'listReviews',
    tag: 'Orders',
    summary: 'What buyers said about their delivered orders, newest first',
    description:
      'One review per order: 1 to 5 stars and an optional comment, left through the review link the store sends after delivery or on the tracking page. Filters: `storeId`, `orderId` (use it to read the review of one order), `rating` (1-5). A buyer whose personal data was erased shows no name and no comment, but the stars stay. `X-Total-Count` follows the filter.',
    query: reviewsHttp.reviewListQuery,
    response: list('OrderReview'),
    paginated: true,
  },
  'GET /v1/reviews/summary': { id: 'getReviewSummary', tag: 'Orders', summary: 'Average rating and the count per star, for one store or all of them', query: reviewsHttp.reviewSummaryQuery, response: ref('ReviewSummary') },
  'PATCH /v1/orders/{orderId}': { id: 'updateOrder', tag: 'Orders', summary: 'Correct the address or notes of an open order', body: ordersHttp.updateOrderBody, response: ref('Order') },
  'POST /v1/orders/{orderId}/mark-paid': { id: 'markOrderPaid', tag: 'Orders', summary: 'Mark an order as paid manually', response: ref('Order') },
  'POST /v1/orders/{orderId}/cancel': { id: 'cancelOrder', tag: 'Orders', summary: 'Cancel an order', response: ref('Order') },
  'POST /v1/orders/{orderId}/shipments': { id: 'addShipment', tag: 'Orders', summary: 'Add a shipment with part of the order\'s items', body: ordersHttp.addShipmentBody, status: 201, response: ref('Shipment') },
  'PATCH /v1/orders/{orderId}/shipments/{shipmentId}': {
    id: 'updateShipment',
    tag: 'Orders',
    summary: 'Update a shipment (carrier, tracking, status)',
    description:
      'Pick a `carrierCode` from `GET /v1/carriers` (the carrier name is filled in) or type a free-text `carrier`. When the carrier is known, `trackingCode` is normalized (spaces removed, upper-cased where the carrier uses capitals) and checked against its format: a wrong format is a 400, and `"force": true` saves it anyway. Every status change adds an event to the shipment timeline. Moving a shipment to `posted`/`in_transit`, `delivered` or `failed` e-mails the buyer once per shipment and event (when the order has a buyer e-mail and the store has `notifyBuyersOnShipment` on). The e-mail is sent after the update is saved and can never fail the request.',
    body: ordersHttp.updateShipmentBody,
    response: ref('Shipment'),
  },
  'GET /v1/orders/{orderId}/shipments/{shipmentId}/events': { id: 'listShipmentEvents', tag: 'Orders', summary: 'Timeline of a shipment, newest first', response: list('ShipmentEvent') },
  'POST /v1/orders/{orderId}/shipments/{shipmentId}/events': {
    id: 'addShipmentEvent',
    tag: 'Orders',
    summary: 'Add a manual note to the shipment timeline',
    description: 'Does not change the shipment status. `visibleToBuyer: false` keeps it internal. `occurredAt` (optional ISO 8601) defaults to now; a malformed value is 400 `validation_error`, a well-formed one more than 5 minutes in the future is 422 `business_rule_violation`.',
    body: ordersHttp.shipmentNoteBody,
    status: 201,
    response: ref('ShipmentEvent'),
  },
  'GET /v1/carriers': { id: 'listCarriers', tag: 'Orders', summary: 'Carriers the platform knows (links, tracking-code formats, integration capabilities)', response: list('Carrier') },
  'GET /v1/orders/{orderId}/payments': { id: 'listOrderPayments', tag: 'Payments', summary: 'Payments of an order', response: list('Payment') },
  'GET /v1/orders/{orderId}/refunds': { id: 'listOrderRefunds', tag: 'Payments', summary: 'Refunds of an order, newest first', response: list('Refund') },
  'POST /v1/orders/{orderId}/refunds': {
    id: 'createRefund',
    tag: 'Payments',
    summary: 'Refund (part of) a paid order',
    description:
      'Needs `orders:refund` (owner and admin only). The **`Idempotency-Key` header is required** (8-128 characters; letters, digits, `. _ : -`): repeating a call with the same key returns the same refund (header `Idempotent-Replayed: true`) and never refunds twice; the same key with a different amount or reason is a 409. Omit `amountCents` to refund everything still refundable. Several partial refunds are allowed until the order total is reached (422 `business_rule_violation` beyond that, or when the order is unpaid). The money goes back through the store\'s own Pagar.me key (`DELETE /charges/{id}`): cards answer at once (`status: succeeded`); Pix may stay `pending` until the gateway\'s `charge.refunded` webhook confirms it. Boleto cannot be refunded through the gateway: the call fails with 422 `refund_not_supported` and the operator refunds the buyer at the bank and records it with `"manual": true` (also for orders paid outside the gateway). A gateway failure answers 502 `gateway_error` and leaves the order untouched. On success the order\'s `refundedCents` and its payment status (`partially_refunded` / `refunded`) change in one transaction, and the buyer is e-mailed once when the store has `notifyBuyersOnRefund` on. Refunds issued after a revenue-fee invoice are **not** deducted from that invoice.',
    body: refundsHttp.refundBody,
    headerParams: [{ name: 'Idempotency-Key', description: 'Unique per refund attempt; reuse it only to retry the same attempt' }],
    status: 201,
    response: ref('Refund'),
    notes: 'Statuses: 201 created (also for replays), 409 key reused for a different refund, 422 `business_rule_violation` / `refund_not_supported`, 502 `gateway_error`.',
  },
  'POST /v1/orders/{orderId}/payments/link': { id: 'createPaymentLink', tag: 'Payments', summary: 'Create (or return the still-valid) payment link', body: paymentsHttp.paymentLinkBody, status: 201, response: ref('Payment') },
  'PUT /v1/stores/{storeId}/payment-credentials/{provider}': { id: 'saveGatewayCredentials', tag: 'Payments', summary: 'Save the store\'s own gateway keys', body: credentialsHttp.saveBody, response: ref('SavedCredentials'), notes: 'Never cached; the webhook password is returned only here.' },
  'GET /v1/stores/{storeId}/payment-credentials/{provider}': { id: 'getGatewayCredentialStatus', tag: 'Payments', summary: 'Whether the gateway is configured (never the secret)', response: ref('CredentialStatus') },

  'GET /v1/stores/{storeId}/domains': { id: 'listDomains', tag: 'Domains', summary: 'Custom domains of a store', description: 'Each domain carries its `status`, `statusReason` and the `dnsInstructions` the tenant must apply (as last computed by add/verify; this call does not contact Vercel).', response: list('StoreDomain') },
  'POST /v1/stores/{storeId}/domains': { id: 'addDomain', tag: 'Domains', summary: 'Add a custom domain', description: 'Attaches the hostname to the storefront\'s Vercel project and returns `dnsInstructions`. Adding a hostname the project already holds is fine (idempotent). 429 with `Retry-After` when Vercel\'s domain-add limit is hit; 502 when Vercel cannot be reached.', body: domainsHttp.addDomainBody, status: 201, response: ref('StoreDomain') },
  'POST /v1/stores/{storeId}/domains/{domainId}/verify': { id: 'verifyDomain', tag: 'Domains', summary: 'Re-check DNS / ownership / certificate status', description: 'Asks Vercel to verify ownership (TXT challenge, when required) and whether the DNS is configured; the domain becomes `active` only when both are true. Returns the refreshed `dnsInstructions` and `statusReason`.', response: ref('StoreDomain') },
  'DELETE /v1/stores/{storeId}/domains/{domainId}': { id: 'removeDomain', tag: 'Domains', summary: 'Remove a custom domain', description: 'Detaches the hostname from Vercel first (already absent counts as removed); if Vercel cannot be reached the domain is kept and the call can be repeated.', status: 204 },

  'GET /v1/stores/{storeId}/products': { id: 'listStoreProducts', tag: 'Storefront', summary: 'Catalog entries and their visibility in this store', response: list('StoreProduct') },
  'PUT /v1/stores/{storeId}/products/{productId}': { id: 'publishStoreProduct', tag: 'Storefront', summary: 'Publish a product in the store, or change its price/position/visibility', body: storefrontHttp.publishBody, status: 204 },
  'DELETE /v1/stores/{storeId}/products/{productId}': { id: 'unpublishStoreProduct', tag: 'Storefront', summary: 'Remove a product from the store', status: 204 },
  'POST /v1/orders/{orderId}/share-link': { id: 'createOrderShareLink', tag: 'Storefront', summary: 'Issue the customer\'s order access token', status: 201, response: object({ token: text }), notes: 'Rotates the token: links issued before stop working. Never cached.' },

  'GET /v1/stores/{storeId}/theme': { id: 'getStoreTheme', tag: 'Design', summary: 'The saved design', response: ref('StoreThemeState') },
  'PUT /v1/stores/{storeId}/theme': { id: 'saveStoreTheme', tag: 'Design', summary: 'Save the design (`null` removes it)', body: designHttp.themeBody, response: object({ theme: nullable(ref('StoreTheme')) }) },
  'POST /v1/stores/{storeId}/theme/preview': { id: 'createThemePreview', tag: 'Design', summary: 'A signed link to preview an unsaved design on the storefront', body: designHttp.themeBody, response: ref('ThemePreview') },

  'GET /v1/agents': { id: 'listAgents', tag: 'WhatsApp', summary: 'AI agents', response: list('Agent') },
  'POST /v1/agents': { id: 'createAgent', tag: 'WhatsApp', summary: 'Create an agent', body: assistantHttp.createAgentBody, status: 201, response: ref('Agent') },
  'PATCH /v1/agents/{agentId}': { id: 'updateAgent', tag: 'WhatsApp', summary: 'Update an agent', body: assistantHttp.updateAgentBody, response: ref('Agent') },
  'DELETE /v1/agents/{agentId}': { id: 'deleteAgent', tag: 'WhatsApp', summary: 'Delete an agent', status: 204 },
  'GET /v1/channels': { id: 'listChannels', tag: 'WhatsApp', summary: 'WhatsApp channels', response: list('Channel') },
  'POST /v1/channels': {
    id: 'createChannel',
    tag: 'WhatsApp',
    summary: 'Create a channel',
    description: 'For Baileys the response carries the QR code once: scan it from WhatsApp > Linked devices.',
    body: assistantHttp.createChannelBody,
    status: 201,
    response: object({ channel: ref('Channel'), qrBase64: nullable(text), pairingCode: nullable(text) }),
  },
  'PATCH /v1/channels/{channelId}': { id: 'updateChannel', tag: 'WhatsApp', summary: 'Rename a channel or change its agent', body: assistantHttp.updateChannelBody, response: ref('Channel') },
  'POST /v1/channels/{channelId}/connect': { id: 'connectChannel', tag: 'WhatsApp', summary: 'A fresh QR/pairing code and the connection state', response: ref('ChannelConnection') },
  'DELETE /v1/channels/{channelId}': { id: 'deleteChannel', tag: 'WhatsApp', summary: 'Delete a channel and its conversations', status: 204 },
  'GET /v1/conversations': { id: 'listConversations', tag: 'WhatsApp', summary: 'Conversations, most recent first', query: assistantHttp.pageQuery, response: list('Conversation'), paginated: true },
  'GET /v1/conversations/{conversationId}/messages': {
    id: 'getConversationMessages',
    tag: 'WhatsApp',
    summary: 'The latest messages of a conversation',
    query: z.object({ limit: z.string().optional() }),
    response: object({ conversation: ref('Conversation'), messages: array(ref('ChatMessage')) }),
  },
  'POST /v1/conversations/{conversationId}/messages': { id: 'sendStaffMessage', tag: 'WhatsApp', summary: 'Answer as a person (takes the conversation over from the agent)', body: assistantHttp.staffMessageBody, status: 201, response: ref('ChatMessage') },
  'PATCH /v1/conversations/{conversationId}': { id: 'setConversationStatus', tag: 'WhatsApp', summary: 'Hand a conversation to the agent, a person, or close it', body: assistantHttp.conversationStatusBody, status: 204 },
  'GET /v1/order-requests': { id: 'listOrderRequests', tag: 'WhatsApp', summary: 'Off-catalog orders proposed by the agents', query: assistantHttp.pageQuery, response: list('OrderRequest'), paginated: true },
  'POST /v1/order-requests/{requestId}/approve': {
    id: 'approveOrderRequest',
    tag: 'WhatsApp',
    summary: 'Price and approve a request (creates the order and sends the quote to the customer)',
    description:
      'Staff price every requested item (`unitPricesCents`, one per item). Approving creates the real order (pending payment, `source: quote`, linked to the conversation for the analytics). Unless `notifyCustomer` is `false`, the customer who asked for it on WhatsApp is then sent the quote (items, total and, when the store has a payment gateway, a payment link) from the store\'s connected channel, and the message is kept in the conversation. The answer is the order plus `customerNotification`: `sent`, `no_channel` (no connected channel), `failed` (the send failed: tell the customer yourself) or `skipped` (not asked for, or no usable phone). The approval never fails because of the message.',
    body: assistantHttp.approveOrderRequestBody,
    status: 201,
    response: { allOf: [ref('Order'), object({ customerNotification: enumOf('sent', 'no_channel', 'failed', 'skipped') })] },
  },
  'POST /v1/order-requests/{requestId}/reject': { id: 'rejectOrderRequest', tag: 'WhatsApp', summary: 'Reject a request', status: 204 },

  'GET /v1/billing': { id: 'getBilling', tag: 'Billing', summary: 'Plan, usage and the fee accumulated so far', response: ref('BillingOverview') },
  'GET /v1/billing/fees': { id: 'listFees', tag: 'Billing', summary: 'Revenue-fee history', query: billingHttp.feesQuery, response: list('FeePeriod') },
  'POST /v1/billing/checkout': { id: 'startCheckout', tag: 'Billing', summary: 'Stripe Checkout URL for a plan', body: billingHttp.checkoutBody, response: ref('RedirectUrl') },
  'POST /v1/billing/portal': { id: 'openBillingPortal', tag: 'Billing', summary: 'Stripe Billing Portal URL', response: ref('RedirectUrl') },

  'GET /v1/dashboard/summary': { id: 'getDashboardSummary', tag: 'Dashboard', summary: 'Counters and revenue for the home screen', response: ref('DashboardSummary'), notes: 'Never cached.' },
  'GET /v1/analytics/agents': {
    id: 'getAgentFunnel',
    tag: 'Dashboard',
    summary: 'Funnel from conversation to order to payment, by WhatsApp agent',
    description:
      'Follows the conversations **started** in the period (`from`/`to`, inclusive `YYYY-MM-DD` days on the São Paulo calendar; default the last 30 days, at most 366 days; `storeId` limits it to one store\'s channels): conversations -> answered by the agent -> handed to a person; custom requests and approved quotes; orders linked to those conversations (placed by the agent or created from an approved quote, never test or cancelled orders) -> paid -> revenue net of refunds. Orders and payments are counted whenever they happen, so recent conversations are still maturing. `aiReplies` counts the agent\'s messages sent in the period. Conversations of channels without an agent come as `agentId: null`, name "Sem agente".',
    query: analyticsHttp.agentFunnelQuery,
    response: ref('AgentFunnel'),
    notes: 'Never cached.',
  },

  'GET /v1/audit-logs': {
    id: 'listAuditLogs',
    tag: 'Audit',
    summary: 'Audit log of the tenant, newest first',
    description:
      'Who did what and when: every change made through the dashboard API, provider webhooks and the platform\'s staff. Append-only. Needs `audit:read` (owner, admin). Filters: `actor` (user id), `actorType`, `action` (prefix: `order.` matches `order.refund.requested`), `entityType`, `entityId`, `storeId`, `from`/`to` (ISO dates). Paginated with `limit` (1-200, default 50) and `offset`; the total is in `X-Total-Count`.',
    query: auditHttp.auditLogsQuery,
    response: list('AuditLog'),
    paginated: true,
  },
  'GET /v1/audit-logs/export': {
    id: 'exportAuditLogs',
    tag: 'Audit',
    summary: 'The audit log as CSV',
    description:
      'Same filters as the list (without paging). `text/csv`, newest first, at most 10,000 rows (`X-Export-Truncated: true` says more matched: narrow the period). Cells that could run as spreadsheet formulas (starting with `=`, `+`, `-`, `@`) are prefixed with an apostrophe. The export itself is written to the audit log (`audit.exported`). Retention: the API never deletes entries; the operator runs `pnpm audit:purge`.',
    query: auditHttp.auditLogsQuery,
    csv: true,
  },

  'GET /v1/admin/overview': { id: 'adminOverview', tag: 'Admin', summary: 'Platform health: tenants, MRR estimate, GMV, orders, dead jobs, domains', response: ref('AdminOverview'), notes: 'Platform admins only (Clerk `publicMetadata.role = "admin"`). Anyone else who is signed in gets 404, so the admin API\'s existence is not revealed; 503 `service_unavailable` when Clerk cannot be asked (fails closed).' },
  'GET /v1/admin/tenants': { id: 'adminListTenants', tag: 'Admin', summary: 'Tenants with plan, usage and last activity', query: adminHttp.adminTenantsQuery, response: list('AdminTenantRow'), paginated: true },
  'GET /v1/admin/search': {
    id: 'adminSearch',
    tag: 'Admin',
    summary: 'Global search: who owns a store, domain, origin, e-mail or id',
    description:
      '`q` (2-100 characters, case-insensitive, partial matches) is matched against tenant names, store slugs (current and **former** ones), store names, custom domain hostnames, stores\' allowed origins (a pasted URL such as `https://loja.vercel.app/x` is reduced to its host), and members\' e-mails and names. A pasted uuid also finds the tenant, store or order with that id. Exact matches come first (then prefix, then partial); at most 20 results per `kind`, each entity once (with its best match). Not paginated.',
    query: adminSearchHttp.adminSearchQuery,
    response: ref('AdminSearch'),
    notes: 'Members\' e-mails are personal data: the route is for platform admins only, like every `/v1/admin` route.',
  },
  'GET /v1/admin/tenants/{tenantId}': { id: 'adminGetTenant', tag: 'Admin', summary: 'One tenant: profile, members, stores and domains, subscription, usage vs plan limits, GMV by month, recent audit', response: ref('AdminTenantDetail'), notes: 'Reading it is audited (`admin.tenant.viewed`). There is no impersonation: admins never act inside a tenant.' },
  'POST /v1/admin/tenants/{tenantId}/suspend': {
    id: 'adminSuspendTenant',
    tag: 'Admin',
    summary: 'Suspend a tenant',
    description: '`reason` is required. The tenant\'s dashboard API answers 403 `tenant_suspended` (except `GET /v1/billing`), its storefront, order pages and custom domains answer 404, checkout is blocked and the AI worker and buyer e-mails stop. Stripe billing keeps running. Reversible. 409 when already suspended.',
    body: adminHttp.suspensionBody,
    status: 200,
    response: ref('AdminTenantSuspension'),
  },
  'GET /v1/admin/tenants/{tenantId}/plan-grant': { id: 'adminGetPlanGrants', tag: 'Admin', summary: 'The tenant\'s active plan grant and the grant history', response: ref('AdminTenantPlanGrants'), notes: '404 unknown tenant.' },
  'POST /v1/admin/tenants/{tenantId}/plan-grant': {
    id: 'adminGrantPlan',
    tag: 'Admin',
    summary: 'Grant a plan to a tenant without Stripe (courtesy, partnership, tests)',
    description:
      'An active grant decides the tenant\'s plan (limits, AI replies) **ahead of** its Stripe subscription and of the default plan, until `expiresAt` (ISO date-time with a time zone, in the future, within 5 years; omit or null for no expiry) or until revoked. It replaces the tenant\'s current grant. Only an **active, non-default** plan can be granted (a grant whose plan is archived later keeps working). The Stripe subscription is not touched: it keeps being billed (with its own plan\'s revenue fee) if there is one; a tenant without a subscription has no invoice, so no fee is collected. `reason` (3-500 characters) is required. Audited as `admin.billing.plan_granted` in the tenant\'s own trail.',
    body: adminPlanGrantsHttp.grantPlanBody,
    status: 201,
    response: ref('AdminPlanGrant'),
    notes: '400 unknown, default or archived plan, or a bad `expiresAt`; 404 unknown tenant; 409 when a concurrent grant won.',
  },
  'POST /v1/admin/tenants/{tenantId}/plan-grant/revoke': { id: 'adminRevokePlanGrant', tag: 'Admin', summary: 'End the tenant\'s active plan grant now', description: 'The tenant goes back to its subscription\'s plan or the default plan (nothing is deleted: only new additions are blocked). Audited as `admin.billing.plan_grant_revoked`.', status: 200, response: ref('AdminPlanGrant'), notes: '404 unknown tenant; 409 when there is no active grant.' },
  'POST /v1/admin/tenants/{tenantId}/unsuspend': { id: 'adminUnsuspendTenant', tag: 'Admin', summary: 'Reinstate a suspended tenant', body: adminHttp.suspensionBody, response: ref('AdminTenantSuspension'), notes: '`reason` is required. 409 when the tenant is not suspended, or when its deletion has started (there is no way back).' },
  'POST /v1/admin/tenants/{tenantId}/delete': {
    id: 'adminDeleteTenant',
    tag: 'Admin',
    summary: 'Delete a tenant and all its data (irreversible)',
    description:
      'Also how an LGPD erasure request for a whole company is served. Preconditions: the tenant is **suspended** (422 `business_rule_violation` otherwise) and `confirmName` is its exact name (400 otherwise). Answers **202** with the progress at once; the steps run in the background (follow them with `GET .../deletion`): cancel the Stripe subscription now (no proration credit) and bill the revenue fee earned since the last renewal through the final settlement; delete gateway/carrier credentials and WhatsApp instance tokens; delete the Evolution instances of every channel; remove the custom domains from the Vercel project; delete every uploaded file under the tenant\'s storage prefix; then, in one transaction, every row of the tenant (stores, catalog, customers, orders, payments, refunds, conversations, agents, channels, members, invitations, subscription, fee ledger, usage...), its audit entries and the tenant itself. Clerk users are not deleted (they may belong to other companies): only their memberships. Kept on purpose: the platform-level record (`tenant_deletions`: id, name, who asked, when, counts) and two platform audit entries (`admin.tenant.deletion_requested`, `admin.tenant.deleted`, no tenant id); the Stripe customer and its invoices stay in Stripe. Every step is idempotent: a failed or interrupted deletion is resumed by calling this again (same `confirmName`). The suspension can no longer be lifted once a deletion exists.',
    body: adminHttp.deleteTenantBody,
    status: 202,
    response: ref('AdminTenantDeletion'),
    notes: '404 unknown tenant; 409 already deleted; while it is running, a repeat returns the current progress without starting a second run.',
  },
  'GET /v1/admin/tenants/{tenantId}/deletion': { id: 'adminGetTenantDeletion', tag: 'Admin', summary: 'Progress (or record) of a tenant deletion', response: ref('AdminTenantDeletion'), notes: '404 when no deletion was ever requested for this tenant. Still answers after the tenant is gone (`status: completed`).' },
  'GET /v1/admin/audit-logs': { id: 'adminListAuditLogs', tag: 'Admin', summary: 'Audit log across tenants', description: 'Same filters as the tenant audit log plus `tenantId`.', query: adminHttp.adminAuditQuery, response: list('AdminAuditLog'), paginated: true },
  'GET /v1/admin/ai-jobs': { id: 'adminListAiJobs', tag: 'Admin', summary: 'Dead or failed AI jobs (default `dead`)', query: adminHttp.adminAiJobsQuery, response: list('AdminAiJob'), paginated: true },
  'POST /v1/admin/ai-jobs/{jobId}/retry': { id: 'adminRetryAiJob', tag: 'Admin', summary: 'Queue a dead or failed AI job again', status: 200, response: ref('AdminAiJob'), notes: '404 when the job is not dead/failed; 409 when its conversation already has a queued job.' },
  'GET /v1/admin/domains': { id: 'adminListDomains', tag: 'Admin', summary: 'Custom domains by status (default: pending and failed)', query: adminHttp.adminStatusQuery, response: list('AdminDomain'), paginated: true },
  'GET /v1/admin/channels': {
    id: 'adminListChannels',
    tag: 'Admin',
    summary: 'WhatsApp channels of every tenant, the ones needing attention first',
    description:
      '`attentionReasons`: `disconnected` (stored status), `no_agent`, `agent_inactive`, `agent_not_answering` (a contact message of the last 24 h in an agent-handled conversation has had no reply, from the agent or the staff, for more than 15 minutes). Filters: `status`, `attention=true` (only channels needing attention), `q` (tenant, store or channel name, store slug, tenant id). Instance credentials and contact numbers are never returned.',
    query: adminInsightsHttp.adminChannelsQuery,
    response: list('AdminChannel'),
    paginated: true,
  },
  'GET /v1/admin/ai-usage': {
    id: 'adminAiUsage',
    tag: 'Admin',
    summary: 'AI usage per tenant for a month, heaviest first, with month totals',
    description:
      '`month` = `YYYY-MM` (default: the current month, Brazil UTC-3; never a future one). AI replies are the counter the plan allowance uses; `estimatedCostCents` is an **estimate** from assumed unit costs (`unitCostCents`), not a provider bill. `totals` cover every tenant; `items` is the requested page and `X-Total-Count` the number of tenants.',
    query: adminInsightsHttp.adminAiUsageQuery,
    response: ref('AdminAiUsage'),
    paginated: true,
  },
  'GET /v1/admin/refunds': {
    id: 'adminListRefunds',
    tag: 'Admin',
    summary: 'Refunds across tenants (default `status=pending`, oldest first)',
    description: 'The queue of gateway refunds the payment gateway never confirmed. `resolvable: true` marks the ones older than 15 minutes.',
    query: adminHttp.adminStatusQuery,
    response: list('AdminRefund'),
    paginated: true,
  },
  'POST /v1/admin/refunds/{refundId}/resolve': {
    id: 'adminResolveRefund',
    tag: 'Admin',
    summary: 'Close a refund stuck in `pending`',
    description:
      'For the refund that stays `pending` because the gateway never confirmed it. **Nothing is read from the gateway**: the admin checks the gateway\'s dashboard first and reports the truth in `outcome`. `succeeded`: the order\'s `refundedCents` and payment status (`partially_refunded` / `refunded`) are updated in one transaction (under the order lock) and the buyer is e-mailed; `failed`: the reserved amount is freed and `failureCode` is `admin_resolved` (`note` becomes `failureMessage`). Only a `pending` refund created more than 15 minutes ago can be resolved (422 `business_rule_violation` otherwise). A refund that already finished is never changed: repeating the same `outcome` returns it unchanged (header `Idempotent-Replayed: true`), the opposite outcome is a 409. Audited as `admin.refund.resolved` (actor `platform_admin`) in the tenant\'s own trail.',
    body: adminHttp.resolveRefundBody,
    status: 200,
    response: ref('AdminResolvedRefund'),
    notes: '404 unknown refund; 409 already finished with a different outcome; 422 too recent or it would exceed the order total.',
  },
  'GET /v1/admin/billing/fee-periods': { id: 'adminListFeePeriods', tag: 'Admin', summary: 'Revenue-fee periods; `status=overdue` = invoiced and unpaid 14+ days after the period ended', query: adminHttp.adminStatusQuery, response: list('AdminFeePeriod'), paginated: true, notes: 'Stripe webhook failures are not listed: the platform only records the events it processed (`webhook_events`), not the ones that failed.' },
  'GET /v1/admin/billing/plans': { id: 'adminListPlans', tag: 'Admin', summary: 'Subscription plans (archived included) with subscriber counts per plan and per price', response: list('AdminPlan'), paginated: true, notes: 'Read straight from the database. Ordered by `sortOrder`, then `key`.' },
  'GET /v1/admin/billing/plans/{planId}': { id: 'adminGetPlan', tag: 'Admin', summary: 'One plan with its current and retired prices', response: ref('AdminPlan') },
  'POST /v1/admin/billing/plans': {
    id: 'adminCreatePlan',
    tag: 'Admin',
    summary: 'Create a paid plan',
    description:
      'Send exactly one of `monthlyPriceCents` (the API creates the Stripe Product and a monthly BRL Price, with idempotency keys derived from the plan) or `stripePriceId` (an existing price, validated against Stripe: active, recurring monthly, BRL; its amount is read from Stripe). Non-default plans always have a price; the default plan is seeded and cannot be created, archived or deleted. Stripe objects are created first and the database row is written in one transaction (with the audit entry): a failure never leaves a half-created plan. `limits` takes exactly `stores` and `members` (integers, `null` = unlimited). With the same `Idempotency-Key` a retry returns the plan it created (`Idempotent-Replayed: true`). 409 `conflict` for a duplicate `key` or a Stripe price that already belongs to a plan; 422 `billing_not_configured` when Stripe is not configured (every paid plan needs it).',
    body: adminPlansHttp.createPlanBody,
    status: 201,
    response: ref('AdminPlan'),
    headerParams: [{ name: 'Idempotency-Key', description: '8-128 characters (letters, digits, `. _ : -`); optional', optional: true }],
  },
  'PATCH /v1/admin/billing/plans/{planId}': {
    id: 'adminUpdatePlan',
    tag: 'Admin',
    summary: 'Edit a plan\'s name, description, fee, limits, trial or position',
    description: 'The `key` never changes. A new `feeBps` applies from each subscriber\'s next renewal invoice; new limits apply at once to additions only (nothing is deleted). The default plan can be edited (it has no trial: `trialDays` must stay 0).',
    body: adminPlansHttp.updatePlanBody,
    response: ref('AdminPlan'),
  },
  'POST /v1/admin/billing/plans/{planId}/price': {
    id: 'adminChangePlanPrice',
    tag: 'Admin',
    summary: 'Change a plan\'s monthly price',
    description:
      'Stripe prices are immutable: a new Stripe Price is created on the plan\'s product and the old one is retired (also archived in Stripe, best effort). **Subscribers keep the price they have** (grandfathered) and still resolve to the plan; new checkouts use the new price. The response says how many subscribers remain on retired prices and whether the new price was added to the Stripe Billing Portal (`portalSync`). 422 for the default or an archived plan, and `billing_not_configured` without Stripe; 409 when the amount is already the current price.',
    body: adminPlansHttp.changePriceBody,
    response: ref('AdminPlanPriceChange'),
  },
  'POST /v1/admin/billing/plans/{planId}/archive': { id: 'adminArchivePlan', tag: 'Admin', summary: 'Archive a plan', description: 'New subscribers can no longer choose it; existing subscribers keep it (fee, limits, price). Plans are never deleted. 422 for the default plan; 409 when already archived.', status: 200, response: ref('AdminPlan') },
  'POST /v1/admin/billing/plans/{planId}/unarchive': { id: 'adminUnarchivePlan', tag: 'Admin', summary: 'Make an archived plan available again', status: 200, response: ref('AdminPlan'), notes: '409 when the plan is not archived.' },
  'GET /v1/admin/announcements': { id: 'adminListAnnouncements', tag: 'Admin', summary: 'Announcements (service notices e-mailed to the companies), newest first', query: adminAnnouncementsHttp.announcementsQuery, response: list('AdminAnnouncement'), paginated: true, notes: '`status`: `draft | sending | sent | failed`.' },
  'GET /v1/admin/announcements/{announcementId}': {
    id: 'adminGetAnnouncement',
    tag: 'Admin',
    summary: 'One announcement with its delivery progress and failures',
    description: 'For a draft, `audienceSize` says how many companies and e-mails it would reach right now (the number to confirm when sending).',
    response: ref('AdminAnnouncementDetail'),
  },
  'POST /v1/admin/announcements': {
    id: 'adminCreateAnnouncement',
    tag: 'Admin',
    summary: 'Write an announcement draft',
    description:
      '`audience`: `all_active` (every active company), `plan` (`planKeys`: companies whose effective plan is one of them) or `tenants` (`tenantIds`, at most 500). `recipientRoles`: `owners` (default) or `owners_admins`. Suspended companies are excluded unless `includeSuspended: true` (never for `all_active`). Unknown plans or companies are a 400. With the same `Idempotency-Key` a retry returns the draft it created (`Idempotent-Replayed: true`).',
    body: adminAnnouncementsHttp.createAnnouncementBody,
    status: 201,
    response: ref('AdminAnnouncement'),
    headerParams: [{ name: 'Idempotency-Key', description: '8-128 characters (letters, digits, `. _ : -`); optional', optional: true }],
  },
  'PATCH /v1/admin/announcements/{announcementId}': { id: 'adminUpdateAnnouncement', tag: 'Admin', summary: 'Edit a draft', body: adminAnnouncementsHttp.updateAnnouncementBody, response: ref('AdminAnnouncement'), notes: '409 once the announcement was sent (only drafts change).' },
  'POST /v1/admin/announcements/{announcementId}/preview': {
    id: 'adminPreviewAnnouncement',
    tag: 'Admin',
    summary: 'Render the e-mail (subject, HTML, text) as recipients will get it',
    description: 'Sends and saves nothing. The body is escaped, then the markdown-lite rules apply; every e-mail ends with the line "Você recebe este aviso por ser responsável por uma loja na Ponteguai."',
    status: 200,
    response: ref('AdminAnnouncementPreview'),
  },
  'POST /v1/admin/announcements/{announcementId}/test': {
    id: 'adminTestAnnouncement',
    tag: 'Admin',
    summary: 'Send the announcement only to the calling admin\'s own e-mail',
    description: 'The subject is prefixed with `[TESTE] `. No delivery is recorded and nobody else is e-mailed. 422 when the admin has no e-mail or no e-mail provider accepted the message.',
    status: 200,
    response: ref('AdminAnnouncementTest'),
  },
  'POST /v1/admin/announcements/{announcementId}/send': {
    id: 'adminSendAnnouncement',
    tag: 'Admin',
    summary: 'Send a draft to its audience (in the background)',
    description:
      '`expectedRecipients` is the number of e-mails the admin confirmed (`audienceSize.emails` of the draft): when the audience changed since, the answer is 409 and nothing is sent. The recipients are resolved once (owners, or owners and admins, with an e-mail; one e-mail per address even when it belongs to several companies) and recorded one row per address; the status becomes `sending` and a background dispatcher sends small batches with a pause in between (each address is tried up to 3 times). It survives restarts (pending deliveries are picked up at boot) and never e-mails an address twice. Calling it again once started changes nothing and returns the announcement (`Idempotent-Replayed: true`). 422 when the audience has nobody.',
    body: adminAnnouncementsHttp.sendAnnouncementBody,
    status: 200,
    response: ref('AdminAnnouncement'),
  },
  'GET /v1/admin/health': {
    id: 'adminHealth',
    tag: 'Admin',
    summary: 'Platform health: status with reasons, integrations (configured, last success, last error), versions, migrations, AI job failures',
    description:
      '`status` is `down` when the database is unreachable or migrations of this build are pending, `degraded` when Redis or the MCP server is unreachable, an integration\'s last call failed or AI jobs died in the last 24 h, `ok` otherwise. Last success / last error of the language model, WhatsApp (Evolution), e-mail and Stripe are kept **in memory by the API process that answers** (they reset on restart; with several replicas each one reports its own). Database and Redis are probed on each call, the MCP server at most every 30 s (`MCP_HEALTH_URL`). No paid call is ever made here. Pagar.me credentials are per store and are not listed.',
    response: ref('AdminHealth'),
  },
  'POST /v1/admin/health/check/{integration}': {
    id: 'adminCheckIntegration',
    tag: 'Admin',
    summary: 'Run a live check of one integration (`llm` or `evolution`)',
    description: '`llm` makes one tiny real model call (it costs money), `evolution` the same harmless request as `pnpm doctor`. The outcome updates the integration\'s last success / last error. At most once a minute per integration and API process: 429 `rate_limited` (with `Retry-After`) otherwise. A failed check still answers 200 with `ok: false`.',
    status: 200,
    response: ref('AdminIntegrationCheck'),
    notes: '404 for an integration without a live check; 422 when it is not configured.',
  },
};

// ------------------------------------------------------------------ builder

const SAFE_INTEGER = Number.MAX_SAFE_INTEGER;

/** zod emits the safe-integer bounds for every `.int()`: noise in a contract. */
function clean(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(clean);
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Json)
      .filter(([key, item]) => key !== '$schema' && !((key === 'minimum' || key === 'maximum') && Math.abs(Number(item)) === SAFE_INTEGER))
      .map(([key, item]) => [key, clean(item)] as const);
    return Object.fromEntries(entries);
  }
  return value;
}

const jsonSchemaOf = (schema: z.ZodType): Json => clean(z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' })) as Json;

function queryParameters(schema: z.ZodObject): Json[] {
  const full = jsonSchemaOf(schema) as { properties?: Record<string, Json> };
  return Object.entries(schema.shape).map(([name, field]) => ({
    name,
    in: 'query',
    required: !(field as z.ZodType).safeParse(undefined).success,
    schema: full.properties?.[name] ?? {},
  }));
}

const PERMISSION_DESCRIPTION: Record<Permission, string> = {
  read: 'any member of the tenant',
  'catalog:write': 'owner, admin, operator',
  'customers:write': 'owner, admin, operator',
  'orders:write': 'owner, admin, operator',
  'shipments:write': 'owner, admin, operator, support',
  'conversations:write': 'owner, admin, operator, support',
  'stores:manage': 'owner, admin',
  'payments:manage': 'owner, admin',
  'orders:refund': 'owner, admin',
  'billing:manage': 'owner, admin',
  'team:manage': 'owner, admin',
  'channels:manage': 'owner, admin',
  'audit:read': 'owner, admin',
  'privacy:manage': 'owner, admin',
  'ai_access:manage': 'owner only',
};

const errorResponse = (description: string): Json => ({ description, content: { 'application/json': { schema: ref('Error') } } });

export interface AdminRoute extends ControllerRoute {
  key: string;
}

export function adminRoutes(controllers: readonly ControllerClass[] = ADMIN_CONTROLLERS): AdminRoute[] {
  return controllers.flatMap((controller) => routesOf(controller, API_PREFIX)).map((route) => ({ ...route, key: `${route.method} ${route.path}` }));
}

/**
 * OpenAPI 3.1 description of the authenticated `/v1` API. Paths, methods and `x-required-permission` are read from the
 * controllers' own decorators; summaries, request bodies (the controllers' zod schemas) and responses are declared above.
 * A test fails when a route has no entry here (and when an entry has no route).
 */
export function buildAdminOpenApi(serverUrl: string | null): Json {
  const documented = ADMIN_OPERATIONS;
  const paths: Record<string, Record<string, Json>> = {};

  for (const route of adminRoutes().sort((a, b) => a.key.localeCompare(b.key))) {
    const doc = documented[route.key];
    if (!doc) throw new Error(`${route.key} is not documented in ADMIN_OPERATIONS`);
    const status = route.status;
    const tenantScoped = route.guards.includes('TenantAccessGuard');
    const platformAdmin = route.guards.includes('PlatformAdminGuard');
    const parameters: Json[] = [
      ...[...route.path.matchAll(/\{(\w+)\}/g)].map((match) => ({ name: match[1]!, in: 'path', required: true, schema: match[1] === 'provider' ? enumOf('pagarme') : uuid })),
      ...(doc.query ? queryParameters(doc.query as z.ZodObject) : []),
      ...(doc.headerParams ?? []).map((header) => ({ name: header.name, in: 'header', required: !header.optional, description: header.description, schema: text })),
    ];
    const responses: Record<string, Json> = {
      [String(status)]: {
        description: status === 204 ? 'Done' : status === 202 ? 'Accepted' : 'OK',
        ...(doc.paginated ? { headers: { 'X-Total-Count': { $ref: '#/components/headers/XTotalCount' } } } : {}),
        ...(doc.csv ? { headers: { 'X-Export-Truncated': { description: '`true` when more rows matched than the export cap', schema: { type: 'string', enum: ['true', 'false'] } } } } : {}),
        ...(doc.response ? { content: { 'application/json': { schema: doc.response } } } : {}),
        ...(doc.csv ? { content: { 'text/csv': { schema: { type: 'string' } } } } : {}),
      },
      '400': { $ref: '#/components/responses/InvalidInput' },
      '401': { $ref: '#/components/responses/Unauthenticated' },
      ...(tenantScoped || platformAdmin ? { '403': { $ref: '#/components/responses/Forbidden' } } : {}),
      ...(parameters.some((parameter) => parameter.in === 'path') ? { '404': { $ref: '#/components/responses/NotFound' } } : {}),
    };
    const description = [doc.description, doc.notes].filter(Boolean).join('\n\n');
    const auditActions = AUDITED_ROUTES[route.key];
    (paths[route.path] ??= {})[route.method.toLowerCase()] = {
      operationId: doc.id,
      tags: [doc.tag],
      summary: doc.summary,
      ...(description ? { description } : {}),
      ...(parameters.length > 0 ? { parameters } : {}),
      ...(doc.body ? { requestBody: { required: true, content: { 'application/json': { schema: jsonSchemaOf(doc.body) } } } } : {}),
      responses,
      security: tenantScoped ? [{ clerkBearer: [], tenantHeader: [] }] : [{ clerkBearer: [] }],
      'x-required-permission': platformAdmin ? 'platform_admin' : route.permission,
      'x-permission-granted-to': platformAdmin ? 'platform staff: Clerk users with publicMetadata.role = "admin" (no x-tenant-id)' : PERMISSION_DESCRIPTION[route.permission],
      ...(auditActions ? { 'x-audit-actions': auditActions } : {}),
    };
  }

  return {
    openapi: '3.1.0',
    info: {
      title: 'Ponteguai dashboard API',
      version: '1.0.0',
      description: [
        'The authenticated API behind the store owner\'s panel. For the public storefront API see `/v1/public/openapi.json`.',
        '',
        '- **Authentication**: `Authorization: Bearer <Clerk session token>`. Routes that work inside a tenant also need `x-tenant-id: <tenant uuid>`; the caller\'s role in that tenant is checked against the database on every request.',
        '- **Permissions**: each operation lists the permission it needs in `x-required-permission` (roles: owner, admin, operator, support).',
        '- Money is an integer in **centavos of BRL**. Timestamps are ISO 8601 UTC.',
        '- **Lists** return a plain array. The total number of rows that match the filters (ignoring `limit`/`offset`) is in the `X-Total-Count` response header.',
        '- **Errors** have the shape `{ "error": { "code", "message", "details"?, "requestId" } }`; the same id is in the `X-Request-Id` header. `details` is only present where documented (`tenant_suspended` carries `{ reason, suspendedAt }`).',
        '- **Platform admin** (`/v1/admin`, tag `Admin`): only for the platform\'s own staff (Clerk users with `publicMetadata.role = "admin"`); no `x-tenant-id`; `x-required-permission: platform_admin`. Signed-in users who are not admins get 404 (existence hidden); 503 when Clerk cannot be asked (fails closed).',
        '- **Suspended tenants**: every tenant route answers `403 tenant_suspended` except `GET /v1/billing`; the body carries `error.details: { reason, suspendedAt }` (the reason is written by the platform admin and shown to the tenant).',
        '- **Audit**: mutating operations list the audit actions they write in `x-audit-actions` (see `GET /v1/audit-logs`).',
        '- Responses of other tenants\' resources are `404`, never `403`.',
      ].join('\n'),
    },
    ...(serverUrl ? { servers: [{ url: serverUrl }] } : {}),
    tags: TAGS.map((name) => ({ name })),
    paths: Object.fromEntries(Object.entries(paths).sort(([a], [b]) => a.localeCompare(b))),
    components: {
      securitySchemes: {
        clerkBearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT', description: 'Clerk session token' },
        tenantHeader: { type: 'apiKey', in: 'header', name: 'x-tenant-id', description: 'The tenant the call acts in (uuid). The caller must be a member.' },
      },
      headers: {
        XTotalCount: { description: 'Rows matching the filters, ignoring `limit` and `offset`', schema: { type: 'integer', minimum: 0 } },
      },
      responses: {
        InvalidInput: errorResponse('Invalid input (`validation_error`)'),
        Unauthenticated: errorResponse('Missing or invalid session token (`unauthenticated`)'),
        Forbidden: errorResponse('Not a member of the tenant, or the role lacks the required permission (`forbidden`); the tenant is suspended (`tenant_suspended`, with `error.details.reason` and `error.details.suspendedAt`); not a platform admin (admin routes)'),
        NotFound: errorResponse('Not found (`not_found`), also for resources of other tenants'),
      },
      schemas: schemas(),
    },
  };
}
