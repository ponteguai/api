import { AUDIT_ACTIONS as A, type AuditAction } from './audit';

/**
 * The audit action(s) each mutating route writes (POST/PUT/PATCH/DELETE under /v1), keyed `METHOD /v1/path/{param}`.
 * The use case behind the route records them inside its own transaction. A drift test fails when a mutating route is in
 * neither this table nor `AUDIT_EXEMPT_ROUTES`, or when a table entry has no route: a new endpoint cannot ship
 * without deciding what its audit trail looks like.
 */
export const AUDITED_ROUTES: Record<string, readonly AuditAction[]> = {
  'POST /v1/onboarding/tenants': [A.tenantCreated],
  'POST /v1/invitations/accept': [A.memberInvitationAccepted],
  'PATCH /v1/team/members/{membershipId}': [A.memberRoleChanged],
  'DELETE /v1/team/members/{membershipId}': [A.memberRemoved],
  'POST /v1/team/invitations': [A.memberInvited],
  'DELETE /v1/team/invitations/{invitationId}': [A.memberInvitationRevoked],

  'PATCH /v1/tenants/{tenantId}/ai-access': [A.tenantAiAccessChanged],
  'POST /v1/stores': [A.storeCreated],
  'PATCH /v1/stores/{storeId}': [A.storeUpdated, A.storeStatusChanged],
  'PUT /v1/stores/{storeId}/theme': [A.storeThemePublished, A.storeThemeRemoved],
  'PUT /v1/stores/{storeId}/products/{productId}': [A.storeProductPublished],
  'DELETE /v1/stores/{storeId}/products/{productId}': [A.storeProductUnpublished],

  'POST /v1/products': [A.productCreated],
  'PATCH /v1/products/{productId}': [A.productUpdated],
  'POST /v1/customers': [A.customerCreated],
  'PATCH /v1/customers/{customerId}': [A.customerUpdated],

  'POST /v1/orders': [A.orderCreated],
  'PATCH /v1/orders/{orderId}': [A.orderUpdated],
  'POST /v1/orders/{orderId}/mark-paid': [A.orderMarkedPaid],
  'POST /v1/orders/{orderId}/cancel': [A.orderCancelled],
  'POST /v1/orders/{orderId}/share-link': [A.orderShareLinkCreated],
  'POST /v1/orders/{orderId}/payments/link': [A.orderPaymentLinkCreated],
  'POST /v1/orders/{orderId}/refunds': [A.orderRefundRequested, A.orderRefundSucceeded, A.orderRefundFailed],
  'POST /v1/orders/{orderId}/shipments': [A.shipmentCreated],
  'PATCH /v1/orders/{orderId}/shipments/{shipmentId}': [A.shipmentUpdated],
  'POST /v1/orders/{orderId}/shipments/{shipmentId}/events': [A.shipmentEventAdded],
  'PUT /v1/stores/{storeId}/payment-credentials/{provider}': [A.gatewayCredentialsSaved],

  'POST /v1/stores/{storeId}/domains': [A.domainAdded],
  'POST /v1/stores/{storeId}/domains/{domainId}/verify': [A.domainVerified],
  'DELETE /v1/stores/{storeId}/domains/{domainId}': [A.domainRemoved],

  'POST /v1/agents': [A.agentCreated],
  'PATCH /v1/agents/{agentId}': [A.agentUpdated],
  'DELETE /v1/agents/{agentId}': [A.agentDeleted],
  'POST /v1/channels': [A.channelCreated],
  'PATCH /v1/channels/{channelId}': [A.channelUpdated],
  'DELETE /v1/channels/{channelId}': [A.channelDeleted],
  'POST /v1/conversations/{conversationId}/messages': [A.conversationStaffReplied],
  'PATCH /v1/conversations/{conversationId}': [A.conversationStatusChanged],
  'POST /v1/order-requests/{requestId}/approve': [A.orderRequestApproved],
  'POST /v1/order-requests/{requestId}/reject': [A.orderRequestRejected],

  'POST /v1/billing/checkout': [A.billingCheckoutStarted],
  'POST /v1/billing/portal': [A.billingPortalOpened],

  'POST /v1/admin/tenants/{tenantId}/suspend': [A.tenantSuspended],
  'POST /v1/admin/tenants/{tenantId}/unsuspend': [A.tenantUnsuspended],
  'POST /v1/admin/tenants/{tenantId}/delete': [A.adminTenantDeletionRequested, A.adminTenantDeleted],
  'POST /v1/admin/ai-jobs/{jobId}/retry': [A.adminAiJobRetried],
  'POST /v1/admin/refunds/{refundId}/resolve': [A.adminRefundResolved],
  'POST /v1/admin/billing/plans': [A.adminBillingPlanCreated],
  'PATCH /v1/admin/billing/plans/{planId}': [A.adminBillingPlanUpdated],
  'POST /v1/admin/billing/plans/{planId}/price': [A.adminBillingPlanPriceChanged],
  'POST /v1/admin/billing/plans/{planId}/archive': [A.adminBillingPlanArchived],
  'POST /v1/admin/billing/plans/{planId}/unarchive': [A.adminBillingPlanUnarchived],
  'POST /v1/admin/tenants/{tenantId}/plan-grant': [A.adminBillingPlanGranted],
  'POST /v1/admin/tenants/{tenantId}/plan-grant/revoke': [A.adminBillingPlanGrantRevoked],
  'POST /v1/admin/announcements': [A.adminAnnouncementCreated],
  'PATCH /v1/admin/announcements/{announcementId}': [A.adminAnnouncementUpdated],
  'POST /v1/admin/announcements/{announcementId}/test': [A.adminAnnouncementTestSent],
  'POST /v1/admin/announcements/{announcementId}/send': [A.adminAnnouncementSendStarted],
};

/** Mutating routes that deliberately write no entry, and why. Reviewed together with every addition. */
export const AUDIT_EXEMPT_ROUTES: Record<string, string> = {
  'POST /v1/stores/{storeId}/uploads': 'issues a short-lived signed URL and stores nothing: the image is audited when a product or logo references it',
  'POST /v1/stores/{storeId}/theme/preview': 'signs a preview link of an unsaved design; nothing is saved',
  'POST /v1/stores/{storeId}/theme/suggest': 'asks the model for suggestions; nothing is saved (publishing is audited)',
  'POST /v1/channels/{channelId}/connect': 'asks the provider for a fresh QR code and refreshes the connection status it reports; no configuration changes',
  'POST /v1/admin/health/check/{integration}': 'platform admin live check of an integration (one cheap provider call); nothing is saved, only the in-memory last success / last error',
  'PUT /v1/dev-uploads/*key': 'development-only upload target (the signed URL is the authorization)',
  'POST /v1/admin/announcements/{announcementId}/preview': 'renders the e-mail of a saved announcement for display; nothing is sent or saved',
};

/** Public storefront routes: anonymous buyers, covered by the order and payment records themselves. */
export const AUDIT_EXEMPT_PREFIXES: Record<string, string> = {
  '/v1/public/': 'public storefront (anonymous buyers: checkout, payment links); the resulting orders carry their own history',
};
