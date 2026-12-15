// Typed mirror of the SQL migrations (the migrations are the source of truth for constraints, RLS and FKs).
import { bigint, boolean, date, integer, jsonb, numeric, pgTable, smallint, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import type { PlanLimits } from '../../../modules/billing/domain/plans';
import type { ShippingAddress } from '../../../modules/orders/domain/shipping-address';
import type { StoreBanner } from '../../../modules/tenancy/domain/store-banners';

const cents = (name: string) => bigint(name, { mode: 'number' });
const createdAt = () => timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow();
const updatedAt = () => timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow();

export const tenants = pgTable('tenants', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  // Suspension is set by platform admins only (system scope, enforced by a trigger)
  status: text('status').notNull().default('active'),
  suspendedReason: text('suspended_reason'),
  suspendedAt: timestamp('suspended_at', { withTimezone: true, mode: 'date' }),
  suspendedBy: text('suspended_by'),
  // Opt-in of the company to AI clients (authenticated MCP server); only the owner changes it.
  aiAccessEnabled: boolean('ai_access_enabled').notNull().default(false),
  aiAccessUpdatedAt: timestamp('ai_access_updated_at', { withTimezone: true, mode: 'date' }),
  createdAt: createdAt(),
});

export const stores = pgTable('stores', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  name: text('name').notNull(),
  slug: text('slug').notNull(),
  status: text('status').notNull().default('active'),
  description: text('description'),
  logoUrl: text('logo_url'),
  primaryColor: text('primary_color'),
  contactEmail: text('contact_email'),
  contactPhone: text('contact_phone'),
  externalFrontendUrl: text('external_frontend_url'),
  allowedOrigins: text('allowed_origins').array().notNull().default([]),
  notifyBuyersOnShipment: boolean('notify_buyers_on_shipment').notNull().default(true),
  notifyBuyersOnRefund: boolean('notify_buyers_on_refund').notNull().default(true),
  notifyBuyersWhatsappOnOrder: boolean('notify_buyers_whatsapp_on_order').notNull().default(false),
  notifyBuyersWhatsappOnShipment: boolean('notify_buyers_whatsapp_on_shipment').notNull().default(false),
  notifyBuyersWhatsappOnRefund: boolean('notify_buyers_whatsapp_on_refund').notNull().default(false),
  notifyBuyersWhatsappOnUnpaid: boolean('notify_buyers_whatsapp_on_unpaid').notNull().default(false),
  handoffAlertPhone: text('handoff_alert_phone'),
  notifyBuyersReviewEmail: boolean('notify_buyers_review_email').notNull().default(true),
  notifyBuyersReviewWhatsapp: boolean('notify_buyers_review_whatsapp').notNull().default(false),
  banners: jsonb('banners').$type<StoreBanner[]>().notNull().default([]),
  theme: jsonb('theme').$type<unknown>(),
  createdAt: createdAt(),
});

export const customers = pgTable('customers', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  name: text('name').notNull(),
  phone: text('phone'),
  email: text('email'),
  kind: text('kind').notNull().default('retail'),
  /** Set when the customer's personal data was erased (LGPD): the row stays, anonymized, for the orders that point to it. */
  erasedAt: timestamp('erased_at', { withTimezone: true, mode: 'date' }),
  createdAt: createdAt(),
});

export const products = pgTable('products', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  sku: text('sku').notNull(),
  name: text('name').notNull(),
  description: text('description'),
  brand: text('brand'),
  tags: text('tags').array().notNull().default([]),
  retailPriceCents: cents('retail_price_cents').notNull(),
  wholesalePriceCents: cents('wholesale_price_cents'),
  active: boolean('active').notNull().default(true),
  imageUrls: jsonb('image_urls').$type<string[]>().notNull().default([]),
  createdAt: createdAt(),
});

export const orders = pgTable('orders', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  storeId: uuid('store_id').notNull(),
  customerId: uuid('customer_id').notNull(),
  status: text('status').notNull(),
  totalCents: cents('total_cents').notNull(),
  notes: text('notes'),
  publicTokenHash: text('public_token_hash'),
  shippingAddress: jsonb('shipping_address').$type<ShippingAddress>(),
  paidAt: timestamp('paid_at', { withTimezone: true, mode: 'date' }),
  refundedCents: cents('refunded_cents').notNull().default(0),
  /** Placed while the store's gateway credentials were a sandbox key: excluded from revenue and the fee base. Never changes. */
  isTest: boolean('is_test').notNull().default(false),
  /** Where the order came from (storefront, agent, quote, manual); null for orders that predate the field. */
  source: text('source'),
  /** The WhatsApp conversation the order came out of (agent orders and approved quotes). */
  conversationId: uuid('conversation_id'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const storeProducts = pgTable('store_products', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  storeId: uuid('store_id').notNull(),
  productId: uuid('product_id').notNull(),
  priceCents: cents('price_cents'),
  position: integer('position').notNull().default(0),
  visible: boolean('visible').notNull().default(true),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const checkoutRequests = pgTable('checkout_requests', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  storeId: uuid('store_id').notNull(),
  idempotencyKey: text('idempotency_key').notNull(),
  orderId: uuid('order_id').notNull(),
  tokenCiphertext: text('token_ciphertext').notNull(),
  createdAt: createdAt(),
});

export const orderItems = pgTable('order_items', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  orderId: uuid('order_id').notNull(),
  productId: uuid('product_id'),
  description: text('description').notNull(),
  quantity: integer('quantity').notNull(),
  unitPriceCents: cents('unit_price_cents').notNull(),
  position: integer('position').notNull().default(0),
});

export const shipments = pgTable('shipments', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  orderId: uuid('order_id').notNull(),
  carrier: text('carrier'),
  carrierCode: text('carrier_code'),
  trackingCode: text('tracking_code'),
  trackingSyncedAt: timestamp('tracking_synced_at', { withTimezone: true, mode: 'date' }),
  status: text('status').notNull().default('pending'),
  estimatedDeliveryDate: date('estimated_delivery_date', { mode: 'string' }),
  contactName: text('contact_name'),
  contactPhone: text('contact_phone'),
  notes: text('notes'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const shipmentItems = pgTable('shipment_items', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  shipmentId: uuid('shipment_id').notNull(),
  orderItemId: uuid('order_item_id').notNull(),
  quantity: integer('quantity').notNull(),
});

export const users = pgTable('users', {
  id: uuid('id').primaryKey().defaultRandom(),
  clerkUserId: text('clerk_user_id').notNull(),
  email: text('email'),
  emailVerified: boolean('email_verified').notNull().default(false),
  name: text('name'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
  deletedAt: timestamp('deleted_at', { withTimezone: true, mode: 'date' }),
});

export const memberships = pgTable('memberships', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  userId: uuid('user_id').notNull(),
  role: text('role').notNull(),
  createdAt: createdAt(),
});

export const invitations = pgTable('invitations', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  email: text('email').notNull(),
  role: text('role').notNull(),
  tokenHash: text('token_hash').notNull(),
  invitedBy: uuid('invited_by').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
  acceptedAt: timestamp('accepted_at', { withTimezone: true, mode: 'date' }),
  revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'date' }),
  createdAt: createdAt(),
});

export const storeSlugs = pgTable('store_slugs', {
  slug: text('slug').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  storeId: uuid('store_id').notNull(),
  isCurrent: boolean('is_current').notNull().default(true),
  createdAt: createdAt(),
});

export const storeDomains = pgTable('store_domains', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  storeId: uuid('store_id').notNull(),
  hostname: text('hostname').notNull(),
  status: text('status').notNull().default('pending'),
  provider: text('provider').notNull(),
  providerId: text('provider_id'),
  dnsRecords: jsonb('dns_records').$type<{ type: string; host: string; value: string; purpose: string }[]>().notNull().default([]),
  lastError: text('last_error'),
  verifiedAt: timestamp('verified_at', { withTimezone: true, mode: 'date' }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const agents = pgTable('agents', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  name: text('name').notNull(),
  systemPrompt: text('system_prompt').notNull().default(''),
  model: text('model'),
  temperature: numeric('temperature', { precision: 3, scale: 2, mode: 'number' }).notNull().default(0.3),
  enabledTools: jsonb('enabled_tools').$type<string[]>().notNull().default([]),
  active: boolean('active').notNull().default(true),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const channels = pgTable('channels', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  storeId: uuid('store_id').notNull(),
  name: text('name').notNull(),
  provider: text('provider').notNull(),
  integration: text('integration').notNull(),
  instanceName: text('instance_name').notNull(),
  status: text('status').notNull().default('created'),
  phoneNumber: text('phone_number'),
  webhookSecretHash: text('webhook_secret_hash').notNull(),
  instanceTokenCiphertext: text('instance_token_ciphertext'),
  agentId: uuid('agent_id'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const conversations = pgTable('conversations', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  channelId: uuid('channel_id').notNull(),
  contactPhone: text('contact_phone').notNull(),
  contactName: text('contact_name'),
  status: text('status').notNull().default('ai'),
  lastMessageAt: timestamp('last_message_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  createdAt: createdAt(),
});

export const messages = pgTable('messages', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  conversationId: uuid('conversation_id').notNull(),
  direction: text('direction').notNull(),
  sender: text('sender').notNull(),
  body: text('body').notNull(),
  providerMessageId: text('provider_message_id'),
  createdAt: createdAt(),
});

export const orderRequests = pgTable('order_requests', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  storeId: uuid('store_id').notNull(),
  conversationId: uuid('conversation_id'),
  contactPhone: text('contact_phone').notNull(),
  contactName: text('contact_name'),
  items: jsonb('items').$type<{ description: string; quantity: number; notes?: string }[]>().notNull(),
  notes: text('notes'),
  status: text('status').notNull().default('pending'),
  orderId: uuid('order_id'),
  resolvedAt: timestamp('resolved_at', { withTimezone: true, mode: 'date' }),
  createdAt: createdAt(),
});

export const subscriptions = pgTable('subscriptions', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  stripeCustomerId: text('stripe_customer_id').notNull(),
  stripeSubscriptionId: text('stripe_subscription_id'),
  planKey: text('plan_key'),
  stripePriceId: text('stripe_price_id'),
  status: text('status').notNull().default('none'),
  currency: text('currency'),
  startedAt: timestamp('started_at', { withTimezone: true, mode: 'date' }),
  currentPeriodStart: timestamp('current_period_start', { withTimezone: true, mode: 'date' }),
  currentPeriodEnd: timestamp('current_period_end', { withTimezone: true, mode: 'date' }),
  cancelAtPeriodEnd: boolean('cancel_at_period_end').notNull().default(false),
  finalSettledAt: timestamp('final_settled_at', { withTimezone: true, mode: 'date' }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

// Platform-level (no tenant_id): readable by every tenant, writable only in the system scope
export const billingPlans = pgTable('billing_plans', {
  id: uuid('id').primaryKey().defaultRandom(),
  key: text('key').notNull(),
  name: text('name').notNull(),
  description: text('description'),
  feeBps: integer('fee_bps').notNull().default(0),
  limits: jsonb('limits').$type<PlanLimits>().notNull(),
  trialDays: integer('trial_days').notNull().default(0),
  isDefault: boolean('is_default').notNull().default(false),
  status: text('status').notNull().default('active'),
  sortOrder: integer('sort_order').notNull().default(0),
  stripeProductId: text('stripe_product_id'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const billingPlanPrices = pgTable('billing_plan_prices', {
  id: uuid('id').primaryKey().defaultRandom(),
  planId: uuid('plan_id').notNull(),
  stripePriceId: text('stripe_price_id').notNull(),
  amountCents: integer('amount_cents').notNull(),
  currency: text('currency').notNull().default('brl'),
  interval: text('interval').notNull().default('month'),
  status: text('status').notNull().default('current'),
  createdAt: createdAt(),
  retiredAt: timestamp('retired_at', { withTimezone: true, mode: 'date' }),
});

// Tenant scope reads its own grants; only the system scope (platform admin) writes them
export const planGrants = pgTable('plan_grants', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  planKey: text('plan_key').notNull(),
  reason: text('reason').notNull(),
  grantedBy: text('granted_by').notNull(),
  startsAt: timestamp('starts_at', { withTimezone: true, mode: 'date' }).notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }),
  revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'date' }),
  revokedBy: text('revoked_by'),
  createdAt: createdAt(),
});

export const billingFeePeriods = pgTable('billing_fee_periods', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  stripeInvoiceId: text('stripe_invoice_id').notNull(),
  kind: text('kind').notNull(),
  periodStart: timestamp('period_start', { withTimezone: true, mode: 'date' }).notNull(),
  periodEnd: timestamp('period_end', { withTimezone: true, mode: 'date' }).notNull(),
  revenueCents: cents('revenue_cents').notNull(),
  feeBps: integer('fee_bps').notNull(),
  feeCents: cents('fee_cents').notNull(),
  currency: text('currency'),
  status: text('status').notNull(),
  stripeInvoiceItemId: text('stripe_invoice_item_id'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const payments = pgTable('payments', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  orderId: uuid('order_id').notNull(),
  storeId: uuid('store_id').notNull(),
  provider: text('provider').notNull(),
  providerLinkId: text('provider_link_id'),
  providerOrderId: text('provider_order_id'),
  checkoutUrl: text('checkout_url'),
  status: text('status').notNull(),
  amountCents: cents('amount_cents').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

// Refunds of paid orders. Status values, uniqueness per (order, idempotency key) and RLS live in the migration.
export const refunds = pgTable('refunds', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  orderId: uuid('order_id').notNull(),
  chargeRef: text('charge_ref'),
  amountCents: cents('amount_cents').notNull(),
  reason: text('reason').notNull(),
  note: text('note'),
  status: text('status').notNull(),
  source: text('source').notNull().default('gateway'),
  gatewayRef: text('gateway_ref'),
  failureCode: text('failure_code'),
  failureMessage: text('failure_message'),
  idempotencyKey: text('idempotency_key').notNull(),
  requestedBy: uuid('requested_by'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const webhookEvents = pgTable('webhook_events', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  provider: text('provider').notNull(),
  eventId: text('event_id').notNull(),
  eventType: text('event_type').notNull(),
  receivedAt: timestamp('received_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
});

export const paymentCredentials = pgTable('payment_credentials', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  storeId: uuid('store_id').notNull(),
  provider: text('provider').notNull(),
  secretCiphertext: text('secret_ciphertext').notNull(),
  mode: text('mode').notNull().default('live'),
  publicKey: text('public_key'),
  webhookUsername: text('webhook_username').notNull(),
  webhookPasswordHash: text('webhook_password_hash').notNull(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

// Durable queue of AI agent turns. Constraints (status values, one queued job per conversation, RLS) live in the migration.
export const aiJobs = pgTable('ai_jobs', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  conversationId: uuid('conversation_id').notNull(),
  status: text('status').notNull().default('queued'),
  runAfter: timestamp('run_after', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  attempts: integer('attempts').notNull().default(0),
  maxAttempts: integer('max_attempts').notNull().default(5),
  lockedBy: text('locked_by'),
  lockedAt: timestamp('locked_at', { withTimezone: true, mode: 'date' }),
  lastError: text('last_error'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

// Timeline of a shipment (manual notes and status changes, carrier events). Constraints, dedupe and RLS live in the migration.
export const shipmentEvents = pgTable('shipment_events', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  shipmentId: uuid('shipment_id').notNull(),
  occurredAt: timestamp('occurred_at', { withTimezone: true, mode: 'date' }).notNull(),
  status: text('status'),
  description: text('description').notNull(),
  location: text('location'),
  source: text('source').notNull(),
  externalId: text('external_id'),
  visibleToBuyer: boolean('visible_to_buyer').notNull().default(true),
  raw: jsonb('raw').$type<unknown>(),
  createdAt: createdAt(),
});

// Notifications already produced, once per (kind, subject, event). Constraints and RLS live in the migration.
export const notificationLedger = pgTable('notification_ledger', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  kind: text('kind').notNull(),
  subjectId: uuid('subject_id').notNull(),
  event: text('event').notNull(),
  outcome: text('outcome').notNull().default('pending'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

// What a buyer said about a delivered order: one per order. Constraints and RLS live in the migration.
export const orderReviews = pgTable('order_reviews', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  storeId: uuid('store_id').notNull(),
  orderId: uuid('order_id').notNull(),
  rating: smallint('rating').notNull(),
  comment: text('comment'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

// Append-only audit trail (UPDATE/DELETE are refused by the database). Constraints, RLS and the trigger live in the migration.
export const auditLogs = pgTable('audit_logs', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id'),
  storeId: uuid('store_id'),
  occurredAt: timestamp('occurred_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  actorType: text('actor_type').notNull(),
  actorId: text('actor_id'),
  actorLabel: text('actor_label'),
  action: text('action').notNull(),
  entityType: text('entity_type').notNull(),
  entityId: text('entity_id'),
  summary: text('summary').notNull(),
  changes: jsonb('changes').$type<Record<string, unknown> | null>(),
  requestId: text('request_id'),
  ip: text('ip'),
  userAgent: text('user_agent'),
});

// Platform-level service notices e-mailed by platform admins (system scope only). Constraints and RLS live in the migration.
export const announcements = pgTable('announcements', {
  id: uuid('id').primaryKey().defaultRandom(),
  subject: text('subject').notNull(),
  body: text('body').notNull(),
  audience: text('audience').notNull(),
  planKeys: text('plan_keys').array().notNull().default([]),
  tenantIds: uuid('tenant_ids').array().notNull().default([]),
  recipientRoles: text('recipient_roles').notNull().default('owners'),
  includeSuspended: boolean('include_suspended').notNull().default(false),
  status: text('status').notNull().default('draft'),
  createdBy: text('created_by').notNull(),
  sendRequestedBy: text('send_requested_by'),
  sendRequestedAt: timestamp('send_requested_at', { withTimezone: true, mode: 'date' }),
  sentAt: timestamp('sent_at', { withTimezone: true, mode: 'date' }),
  recipientsCount: integer('recipients_count').notNull().default(0),
  sentCount: integer('sent_count').notNull().default(0),
  failedCount: integer('failed_count').notNull().default(0),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

// One row per (announcement, e-mail): what makes a send resumable and never repeated.
export const announcementDeliveries = pgTable('announcement_deliveries', {
  id: uuid('id').primaryKey().defaultRandom(),
  announcementId: uuid('announcement_id').notNull(),
  tenantId: uuid('tenant_id').notNull(),
  userId: uuid('user_id'),
  email: text('email').notNull(),
  status: text('status').notNull().default('pending'),
  attempts: integer('attempts').notNull().default(0),
  lockedUntil: timestamp('locked_until', { withTimezone: true, mode: 'date' }),
  error: text('error'),
  sentAt: timestamp('sent_at', { withTimezone: true, mode: 'date' }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

// Platform-level progress and record of a tenant deletion (no foreign key: it outlives the tenant). System scope writes only.
export const tenantDeletions = pgTable('tenant_deletions', {
  tenantId: uuid('tenant_id').primaryKey(),
  tenantName: text('tenant_name').notNull(),
  requestedBy: text('requested_by').notNull(),
  status: text('status').notNull().default('running'),
  completedSteps: text('completed_steps').array().notNull().default([]),
  report: jsonb('report').$type<Record<string, number | string>>().notNull().default({}),
  lastError: text('last_error'),
  attempts: integer('attempts').notNull().default(1),
  requestedAt: timestamp('requested_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  updatedAt: updatedAt(),
  completedAt: timestamp('completed_at', { withTimezone: true, mode: 'date' }),
});
