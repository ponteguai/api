import { isSensitiveKey, scrubString } from '../../../shared/infrastructure/observability/redaction';

/**
 * Every audited action, by dotted name (`<entity>.<verb>`). Routes declare theirs with `@AuditAction(...)` and the use
 * cases record the same constant, so a drift test can prove that no mutating route silently skips the audit trail.
 */
export const AUDIT_ACTIONS = {
  tenantCreated: 'tenant.created',
  tenantSuspended: 'tenant.suspended',
  tenantUnsuspended: 'tenant.unsuspended',
  tenantAiAccessChanged: 'tenant.ai_access_changed',
  memberInvited: 'member.invited',
  memberInvitationRevoked: 'member.invitation_revoked',
  memberInvitationAccepted: 'member.invitation_accepted',
  memberRoleChanged: 'member.role_changed',
  memberRemoved: 'member.removed',
  storeCreated: 'store.created',
  storeUpdated: 'store.updated',
  storeStatusChanged: 'store.status_changed',
  storeThemePublished: 'store.theme_published',
  storeThemeRemoved: 'store.theme_removed',
  storeProductPublished: 'store.product_published',
  storeProductUnpublished: 'store.product_unpublished',
  productCreated: 'product.created',
  productUpdated: 'product.updated',
  customerCreated: 'customer.created',
  customerUpdated: 'customer.updated',
  customerExported: 'customer.exported',
  customerErased: 'customer.erased',
  orderCreated: 'order.created',
  orderUpdated: 'order.updated',
  orderMarkedPaid: 'order.marked_paid',
  orderCancelled: 'order.cancelled',
  orderShareLinkCreated: 'order.share_link_created',
  orderPaymentLinkCreated: 'order.payment_link_created',
  orderRefundRequested: 'order.refund.requested',
  orderRefundSucceeded: 'order.refund.succeeded',
  orderRefundFailed: 'order.refund.failed',
  shipmentCreated: 'shipment.created',
  shipmentUpdated: 'shipment.updated',
  shipmentEventAdded: 'shipment.event_added',
  shipmentEventsReceived: 'shipment.events_received',
  gatewayCredentialsSaved: 'gateway_credentials.saved',
  domainAdded: 'domain.added',
  domainVerified: 'domain.verified',
  domainRemoved: 'domain.removed',
  billingCheckoutStarted: 'billing.checkout_started',
  billingPortalOpened: 'billing.portal_opened',
  billingSubscriptionChanged: 'billing.subscription_changed',
  agentCreated: 'agent.created',
  agentUpdated: 'agent.updated',
  agentDeleted: 'agent.deleted',
  channelCreated: 'channel.created',
  channelUpdated: 'channel.updated',
  channelDeleted: 'channel.deleted',
  conversationStatusChanged: 'conversation.status_changed',
  conversationStaffReplied: 'conversation.staff_replied',
  orderRequestApproved: 'order_request.approved',
  orderRequestRejected: 'order_request.rejected',
  auditExported: 'audit.exported',
  adminTenantViewed: 'admin.tenant.viewed',
  adminTenantDeletionRequested: 'admin.tenant.deletion_requested',
  adminTenantDeleted: 'admin.tenant.deleted',
  adminAiJobRetried: 'admin.ai_job.retried',
  adminRefundResolved: 'admin.refund.resolved',
  adminBillingPlanCreated: 'admin.billing.plan.created',
  adminBillingPlanUpdated: 'admin.billing.plan.updated',
  adminBillingPlanPriceChanged: 'admin.billing.plan.price_changed',
  adminBillingPlanArchived: 'admin.billing.plan.archived',
  adminBillingPlanUnarchived: 'admin.billing.plan.unarchived',
  adminBillingPlanGranted: 'admin.billing.plan_granted',
  adminBillingPlanGrantRevoked: 'admin.billing.plan_grant_revoked',
  adminAnnouncementCreated: 'admin.announcement.created',
  adminAnnouncementUpdated: 'admin.announcement.updated',
  adminAnnouncementTestSent: 'admin.announcement.test_sent',
  adminAnnouncementSendStarted: 'admin.announcement.send_started',
} as const;

export type AuditAction = (typeof AUDIT_ACTIONS)[keyof typeof AUDIT_ACTIONS];
export const AUDIT_ACTION_VALUES: readonly string[] = Object.values(AUDIT_ACTIONS);

export const ACTOR_TYPES = ['user', 'platform_admin', 'system', 'webhook', 'mcp'] as const;
export type ActorType = (typeof ACTOR_TYPES)[number];

export interface AuditActor {
  type: ActorType;
  id: string | null;
  /** Snapshot taken when the action happened (name, or a masked e-mail), so it survives the user being deleted. */
  label: string | null;
}

/** What a use case reports. The actor, request id, IP and user agent come from the request context. */
export interface AuditEntry {
  /** null only for platform-level events (platform admins, system jobs). */
  tenantId: string | null;
  storeId?: string | null;
  action: AuditAction;
  entityType: string;
  entityId?: string | null;
  summary: string;
  /** Fields of the entity that changed; only the allowlisted, non-sensitive ones are kept (see `sanitizeChanges`). */
  changes?: Record<string, unknown> | null;
  /** Overrides the actor taken from the request context (webhooks, system jobs, platform admins). */
  actor?: AuditActor;
}

export interface AuditRecord {
  tenantId: string | null;
  storeId: string | null;
  occurredAt: Date;
  actorType: ActorType;
  actorId: string | null;
  actorLabel: string | null;
  action: string;
  entityType: string;
  entityId: string | null;
  summary: string;
  changes: Record<string, unknown> | null;
  requestId: string | null;
  ip: string | null;
  userAgent: string | null;
}

/**
 * The only fields that may reach `changes`, per entity type. Anything not listed is dropped: secrets, tokens,
 * credentials, message bodies, personal contact data and free-text prompts never get a place in the trail.
 */
export const AUDIT_FIELD_ALLOWLIST: Record<string, readonly string[]> = {
  tenant: ['name', 'status', 'reason', 'plan', 'aiAccessEnabled'],
  member: ['role', 'userId', 'emailMasked'],
  invitation: ['role', 'emailMasked'],
  store: ['name', 'slug', 'status', 'description', 'primaryColor', 'logoUrl', 'externalFrontendUrl', 'allowedOrigins', 'notifyBuyersOnShipment', 'notifyBuyersOnRefund', 'notifyBuyersWhatsappOnOrder', 'notifyBuyersWhatsappOnShipment', 'notifyBuyersWhatsappOnRefund', 'notifyBuyersWhatsappOnUnpaid', 'notifyBuyersReviewEmail', 'notifyBuyersReviewWhatsapp'],
  store_theme: ['published', 'themeVersion'],
  store_product: ['productId', 'visible', 'priceCents', 'position'],
  product: ['sku', 'name', 'description', 'brand', 'tags', 'active', 'retailPriceCents', 'wholesalePriceCents', 'imageUrls'],
  customer: ['kind', 'orders', 'conversations', 'orderRequests'],
  order: ['status', 'totalCents', 'storeId', 'itemCount', 'paymentStatus', 'refundedCents'],
  payment: ['provider', 'amountCents', 'status'],
  refund: ['orderId', 'amountCents', 'reason', 'status', 'source', 'manual', 'failureCode', 'refundedCents', 'resolutionNote'],
  shipment: ['status', 'carrier', 'carrierCode', 'trackingCode', 'estimatedDeliveryDate', 'orderId'],
  shipment_event: ['shipmentId', 'status', 'source', 'visibleToBuyer', 'recorded', 'duplicates'],
  gateway_credentials: ['provider', 'storeId', 'mode'],
  domain: ['hostname', 'status', 'provider'],
  subscription: ['planKey', 'status', 'cancelAtPeriodEnd'],
  billing_session: ['planKey'],
  billing_plan: ['key', 'name', 'description', 'feeBps', 'limitsStores', 'limitsMembers', 'limitsChannels', 'limitsAgents', 'limitsAiRepliesPerMonth', 'trialDays', 'sortOrder', 'status', 'monthlyPriceCents', 'stripePriceId'],
  agent: ['name', 'active', 'model', 'temperature', 'enabledTools', 'systemPrompt'],
  channel: ['name', 'provider', 'integration', 'agentId', 'storeId', 'status'],
  conversation: ['status'],
  order_request: ['status', 'orderId'],
  audit_export: ['rows', 'truncated', 'filters'],
  ai_job: ['status', 'attempts'],
  admin_view: ['section'],
  plan_grant: ['planKey', 'reason', 'expiresAt', 'status'],
  announcement: ['subject', 'audience', 'planKeys', 'tenantCount', 'recipientRoles', 'includeSuspended', 'status', 'recipients', 'companies'],
};

/** Free-text fields that can be long: when a value does not fit the cap its text is not kept at all, only `truncated: true`. */
const BULKY_FIELDS = new Set(['systemPrompt', 'description']);

const MAX_STRING = 200;
const MAX_ARRAY = 20;
const MAX_KEYS = 30;
const REDACTED_KEY = 'redactedFields';

interface SafeValue {
  value: unknown;
  truncated: boolean;
}

function sanitizeValue(value: unknown, depth = 0): SafeValue | undefined {
  if (value === null || typeof value === 'boolean') return { value, truncated: false };
  if (typeof value === 'number') return { value: Number.isFinite(value) ? value : null, truncated: false };
  if (typeof value === 'string') {
    const text = scrubString(value.replace(/[\r\n\t]+/g, ' '));
    return { value: text.slice(0, MAX_STRING), truncated: text.length > MAX_STRING };
  }
  if (value instanceof Date) return { value: value.toISOString(), truncated: false };
  if (Array.isArray(value) && depth < 2) {
    const items = value.slice(0, MAX_ARRAY).map((item) => sanitizeValue(item, depth + 1)).filter((item): item is SafeValue => item !== undefined);
    return { value: items.map((item) => item.value), truncated: value.length > MAX_ARRAY || items.some((item) => item.truncated) };
  }
  return undefined; // objects, functions, symbols: not representable as a safe scalar
}

const isChange = (value: unknown): value is { before?: unknown; after?: unknown } =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Date) && ('before' in value || 'after' in value);

/** `{ field: { before, after } }` for the fields of `fields` whose value differs (compared as JSON). */
export function fieldChanges(before: object, after: object, fields: readonly string[]): Record<string, unknown> {
  const left = before as Record<string, unknown>;
  const right = after as Record<string, unknown>;
  return Object.fromEntries(fields.filter((field) => JSON.stringify(left[field]) !== JSON.stringify(right[field])).map((field) => [field, { before: left[field] ?? null, after: right[field] ?? null }]));
}

/** `{ field: { after } }`: what a new entity looks like. */
export function createdFields(after: object, fields: readonly string[]): Record<string, unknown> {
  const right = after as Record<string, unknown>;
  return Object.fromEntries(fields.filter((field) => right[field] !== undefined).map((field) => [field, { after: right[field] }]));
}

/** `{ field: { before } }`: what a removed entity was. */
export function deletedFields(before: object, fields: readonly string[]): Record<string, unknown> {
  const left = before as Record<string, unknown>;
  return Object.fromEntries(fields.filter((field) => left[field] !== undefined).map((field) => [field, { before: left[field] }]));
}

/**
 * Keeps only allowlisted, non-sensitive, scalar fields as `{ before?, after?, truncated? }` (a plain value counts as
 * `after`): updates carry both sides of the fields that changed, creates only `after`, deletes only `before`. Strings are
 * scrubbed and capped (`truncated: true` marks a cut value; free-text fields that do not fit keep no text at all).
 * Changed fields outside the allowlist are listed by name in `redactedFields`. Returns null when nothing is left.
 */
export function sanitizeChanges(entityType: string, changes: Record<string, unknown> | null | undefined): Record<string, unknown> | null {
  const allowed = AUDIT_FIELD_ALLOWLIST[entityType];
  if (!allowed || !changes) return null;
  const kept: Record<string, unknown> = {};
  for (const key of allowed) {
    if (!(key in changes) || isSensitiveKey(key) || Object.keys(kept).length >= MAX_KEYS) continue;
    const raw = changes[key];
    const change = isChange(raw) ? raw : { after: raw };
    const before = 'before' in change ? sanitizeValue(change.before) : undefined;
    const after = 'after' in change ? sanitizeValue(change.after) : undefined;
    if (!before && !after) continue;
    const truncated = Boolean(before?.truncated || after?.truncated);
    if (truncated && BULKY_FIELDS.has(key)) {
      kept[key] = { truncated: true };
      continue;
    }
    kept[key] = { ...(before ? { before: before.value } : {}), ...(after ? { after: after.value } : {}), ...(truncated ? { truncated: true } : {}) };
  }
  const redacted = Object.entries(changes)
    .filter(([key, value]) => !allowed.includes(key) && key !== REDACTED_KEY && isChange(value) && !isSensitiveKey(key) && /^[A-Za-z][A-Za-z0-9]{0,39}$/.test(key))
    .map(([key]) => key)
    .slice(0, MAX_KEYS);
  if (redacted.length > 0) kept[REDACTED_KEY] = redacted;
  return Object.keys(kept).length > 0 ? kept : null;
}

// eslint-disable-next-line no-control-regex -- stripping control characters is the point
const singleLine = (text: string, max: number) => text.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max);

/** `maria@example.com` -> `m***@example.com`: enough to recognise the person without keeping their address. */
export function maskEmail(email: string): string {
  const [local, domain] = email.split('@');
  if (!local || !domain) return '[email]';
  return `${local[0]}***@${domain}`.slice(0, 120);
}

export function actorLabelOf(user: { name?: string | null; email?: string | null }): string | null {
  const label = user.name?.trim() || (user.email ? maskEmail(user.email) : '');
  return label ? singleLine(scrubString(label), 120) : null;
}

export function sanitizeUserAgent(value: string | null | undefined): string | null {
  return value ? singleLine(value, 200) || null : null;
}

/** Names of the `fields` whose value differs between `before` and `after`. */
export function changedFields(before: object, after: object, fields: readonly string[]): string[] {
  const left = before as Record<string, unknown>;
  const right = after as Record<string, unknown>;
  return fields.filter((field) => JSON.stringify(left[field]) !== JSON.stringify(right[field]));
}

export function toAuditRecord(
  entry: AuditEntry,
  context: { actor: AuditActor; requestId: string | null; ip: string | null; userAgent: string | null; tool?: string | null },
  now: Date,
): AuditRecord {
  const actor = entry.actor ?? context.actor;
  // An AI client's changes name the tool in the summary, so the trail shows how it was made (the suffix always fits the cap)
  const suffix = actor.type === 'mcp' && context.tool && /^[a-z_]{1,40}$/.test(context.tool) ? ` [MCP tool: ${context.tool}]` : '';
  return {
    tenantId: entry.tenantId,
    storeId: entry.storeId ?? null,
    occurredAt: now,
    actorType: actor.type,
    actorId: actor.id ? singleLine(actor.id, 100) : null,
    actorLabel: actor.label ? singleLine(scrubString(actor.label), 120) : null,
    action: entry.action,
    entityType: entry.entityType,
    entityId: entry.entityId ? singleLine(entry.entityId, 100) : null,
    summary: singleLine(scrubString(entry.summary), 300 - suffix.length) + suffix,
    changes: sanitizeChanges(entry.entityType, entry.changes),
    requestId: context.requestId ? singleLine(context.requestId, 100) : null,
    ip: context.ip ? singleLine(context.ip, 64) : null,
    userAgent: sanitizeUserAgent(context.userAgent),
  };
}
