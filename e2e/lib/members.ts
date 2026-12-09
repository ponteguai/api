import type { ApiClient } from './api.js';
import { createUser, type ProvisionedStore } from './platform.js';
import type { StackState } from './state.js';

export type MemberRole = 'admin' | 'operator' | 'support';

/** A new user who joins the shop's tenant through the real invitation flow; returns a client scoped to that tenant. */
export async function addMember(state: StackState, shop: ProvisionedStore, role: MemberRole, options: { firstName?: string } = {}): Promise<ApiClient> {
  const member = await createUser(state, role, options);
  const invitation = await shop.api.post<{ token: string }>('/team/invitations', { email: member.email, role });
  await member.client.post('/invitations/accept', { token: invitation.token });
  return member.client.withTenant(shop.tenantId);
}

/** Creates a shipment for the first item of an order and returns its id. */
export async function createShipment(api: ApiClient, order: { id: string; items: { id: string }[] }, body: Record<string, unknown> = {}): Promise<string> {
  const shipment = await api.post<{ id: string }>(`/orders/${order.id}/shipments`, { items: [{ orderItemId: order.items[0]!.id, quantity: 1 }], ...body });
  return shipment.id;
}
