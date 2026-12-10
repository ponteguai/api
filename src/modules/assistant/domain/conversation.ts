import type { AgentTool } from './agent';

export type ConversationStatus = 'ai' | 'human' | 'closed';
export type MessageSender = 'contact' | 'agent' | 'staff';

export interface Conversation {
  id: string;
  tenantId: string;
  channelId: string;
  contactPhone: string;
  contactName: string | null;
  status: ConversationStatus;
  lastMessageAt: Date;
  createdAt: Date;
}

export interface ChatMessage {
  id: string;
  tenantId: string;
  conversationId: string;
  direction: 'in' | 'out';
  sender: MessageSender;
  body: string;
  providerMessageId: string | null;
  createdAt: Date;
}

export type ChannelStatus = 'created' | 'connecting' | 'connected' | 'disconnected';
export type ChannelIntegration = 'baileys' | 'cloud';

export interface Channel {
  id: string;
  tenantId: string;
  storeId: string;
  name: string;
  provider: 'evolution';
  integration: ChannelIntegration;
  instanceName: string;
  status: ChannelStatus;
  phoneNumber: string | null;
  webhookSecretHash: string;
  /** The instance's own credential, sealed by the vault; only with a shared Evolution behind a gatekeeper. */
  instanceTokenCiphertext: string | null;
  agentId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface OrderRequestItem {
  description: string;
  quantity: number;
  notes?: string;
}

export interface OrderRequest {
  id: string;
  tenantId: string;
  storeId: string;
  conversationId: string | null;
  contactPhone: string;
  contactName: string | null;
  items: OrderRequestItem[];
  notes: string | null;
  status: 'pending' | 'approved' | 'rejected';
  orderId: string | null;
  resolvedAt: Date | null;
  createdAt: Date;
}

/** A conversation is answered by the agent only while it is in the `ai` state. */
export function agentMayReply(conversation: Pick<Conversation, 'status'>, agent: { active: boolean } | null): boolean {
  return conversation.status === 'ai' && agent !== null && agent.active;
}

export const MAX_AGENT_REPLIES_PER_HOUR = 30;
export const AI_CONTEXT_MESSAGES = 20;
export const MAX_TOOL_ROUNDS = 5;

/** Tools that change state; their results are never retried blindly. */
export const STATE_CHANGING_TOOLS: readonly AgentTool[] = ['create_order', 'request_custom_order', 'handoff_to_human'];
