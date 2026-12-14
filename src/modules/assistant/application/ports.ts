import type { AgentTool } from '../domain/agent';
import type { Agent } from '../domain/agent';
import type { AiJob, AiJobStatus, FailureOutcome } from '../domain/ai-job';
import type { ToolSpec } from '../domain/tools';
import type {
  Channel,
  ChannelIntegration,
  ChannelStatus,
  ChatMessage,
  Conversation,
  ConversationStatus,
  OrderRequest,
} from '../domain/conversation';

// ---------------------------------------------------------------- messaging (WhatsApp through Evolution API)

export interface CreateInstanceRequest {
  instanceName: string;
  integration: ChannelIntegration;
  /** Where Evolution delivers events; it sends `Authorization: Bearer <webhookSecret>`. */
  webhookUrl: string;
  webhookSecret: string;
  /** Only for the official Cloud API integration. */
  cloud?: { accessToken: string; phoneNumberId: string; businessId?: string };
}

export type ConnectionState = 'open' | 'connecting' | 'close';

export interface MessagingGateway {
  /** `instanceToken` is the instance's own credential, returned only by a gatekeeper (shared Evolution). */
  createInstance(request: CreateInstanceRequest): Promise<{ qrBase64: string | null; pairingCode: string | null; instanceToken?: string | null }>;
  /** Requests a fresh QR code / pairing code for an instance that is not connected yet. `token` is the instance's own credential, when it has one. */
  connect(instanceName: string, token?: string | null): Promise<{ qrBase64: string | null; pairingCode: string | null }>;
  getState(instanceName: string, token?: string | null): Promise<ConnectionState>;
  sendText(instanceName: string, phone: string, text: string, token?: string | null): Promise<{ providerMessageId: string | null }>;
  /** Sends an image by public URL (the gateway downloads it), with an optional caption. */
  sendImage(instanceName: string, phone: string, imageUrl: string, caption: string | null, token?: string | null): Promise<{ providerMessageId: string | null }>;
  deleteInstance(instanceName: string): Promise<void>;
}

// ---------------------------------------------------------------- language model

export interface LlmToolCall {
  id: string;
  name: string;
  /** Raw JSON as produced by the model; it is validated before use. */
  arguments: string;
}

export type LlmMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string | null; toolCalls?: LlmToolCall[] }
  | { role: 'tool'; toolCallId: string; content: string };

export interface LlmRequest {
  /** null = the deployment's default model. */
  model: string | null;
  temperature: number;
  messages: LlmMessage[];
  tools: ToolSpec[];
}

export interface LlmUsage {
  inputTokens: number;
  outputTokens: number;
}

export interface LlmResponse {
  text: string | null;
  toolCalls: LlmToolCall[];
  /** Tokens billed for this call, when the provider reports them. */
  usage?: LlmUsage;
}

export interface LlmProvider {
  complete(request: LlmRequest): Promise<LlmResponse>;
}

// ---------------------------------------------------------------- persistence

export interface AgentRepository {
  insert(agent: Agent): Promise<void>;
  update(agent: Agent): Promise<void>;
  findById(id: string): Promise<Agent | null>;
  list(): Promise<Agent[]>;
  delete(id: string): Promise<boolean>;
}

export interface ChannelRepository {
  /** Throws ConflictError / NotFoundError for duplicate instance names and unknown stores or agents. */
  insert(channel: Channel): Promise<void>;
  update(channel: Channel): Promise<void>;
  findById(id: string): Promise<Channel | null>;
  list(): Promise<Channel[]>;
  delete(id: string): Promise<boolean>;
  /** System scope: webhooks arrive knowing only the channel id. */
  findForWebhook(id: string): Promise<Channel | null>;
}

export interface ConversationRepository {
  /** Finds or creates the conversation of a contact on a channel, refreshing name and activity. */
  upsertForContact(input: { tenantId: string; channelId: string; contactPhone: string; contactName: string | null; now: Date }): Promise<Conversation>;
  findById(id: string): Promise<Conversation | null>;
  list(filter: { status?: ConversationStatus; limit: number; offset: number }): Promise<Conversation[]>;
  count(filter: { status?: ConversationStatus }): Promise<number>;
  setStatus(id: string, status: ConversationStatus): Promise<void>;
  /** Returns false when the provider message id was already stored (duplicate delivery). */
  insertMessage(message: ChatMessage): Promise<boolean>;
  /** The latest messages in chronological order. */
  listMessages(conversationId: string, limit: number): Promise<ChatMessage[]>;
  countAgentMessagesSince(conversationId: string, since: Date): Promise<number>;
  touch(id: string, now: Date): Promise<void>;
}

export interface OrderRequestRepository {
  insert(request: OrderRequest): Promise<void>;
  findById(id: string, options?: { forUpdate?: boolean }): Promise<OrderRequest | null>;
  list(filter: { status?: OrderRequest['status']; limit: number; offset: number }): Promise<OrderRequest[]>;
  count(filter: { status?: OrderRequest['status'] }): Promise<number>;
  resolve(id: string, status: 'approved' | 'rejected', orderId: string | null, now: Date): Promise<void>;
}

/**
 * Durable, debounced "answer this conversation" jobs. `enqueue` joins the caller's tenant transaction (so the job exists
 * exactly when the inbound message does) and is safe to call repeatedly: repeated calls push the single queued job of
 * the conversation back by the debounce delay instead of adding more jobs.
 */
export interface AiJobQueue {
  enqueue(tenantId: string, conversationId: string): Promise<void>;
}

export interface AiJobStat {
  status: AiJobStatus;
  count: number;
  /** Age of the oldest job in that status (waiting time for queued, running time for running); null when none. */
  oldestAgeSeconds: number | null;
}

export interface RecoveredJob {
  tenantId: string;
  conversationId: string;
  attempts: number;
  outcome: FailureOutcome;
}

/** The worker's side of the queue. `claim`, `recoverStale`, `purge` and `stats` need the system scope; the rest, the job's tenant. */
export interface AiJobRepository {
  /** Atomically moves due jobs to `running` (FOR UPDATE SKIP LOCKED), never two jobs of one conversation at once. */
  claim(workerId: string, limit: number, now: Date, onlyTenantIds?: readonly string[]): Promise<AiJob[]>;
  /** Keeps the lock of a job that is still being processed. False when the lock was lost. */
  heartbeat(job: AiJob, now: Date): Promise<boolean>;
  /** False when the job is no longer locked by this worker (it was recovered and may run elsewhere). */
  complete(job: AiJob, now: Date): Promise<boolean>;
  /** `retryAt: null` buries the job (`dead`). A retry yields to a newer queued job of the same conversation. */
  fail(job: AiJob, error: string, retryAt: Date | null, now: Date): Promise<FailureOutcome>;
  /** Jobs whose worker vanished (lock older than `staleBefore`): retried with backoff, or dead after max attempts. */
  recoverStale(staleBefore: Date, now: Date, retryAt: (attempts: number) => Date, onlyTenantIds?: readonly string[]): Promise<RecoveredJob[]>;
  /** Deletes finished jobs and old dead ones. */
  purge(doneBefore: Date, deadBefore: Date): Promise<number>;
  stats(now: Date): Promise<AiJobStat[]>;
}

export const MESSAGING_GATEWAY = Symbol('MessagingGateway');
export const LLM_PROVIDER = Symbol('LlmProvider');
export const AGENT_REPOSITORY = Symbol('AgentRepository');
export const CHANNEL_REPOSITORY = Symbol('ChannelRepository');
export const CONVERSATION_REPOSITORY = Symbol('ConversationRepository');
export const ORDER_REQUEST_REPOSITORY = Symbol('OrderRequestRepository');
export const AI_JOB_QUEUE = Symbol('AiJobQueue');
export const AI_JOB_REPOSITORY = Symbol('AiJobRepository');

export type { AgentTool, ChannelStatus };
