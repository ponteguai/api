import { Inject, Logger, Module, type BeforeApplicationShutdown, type OnApplicationBootstrap } from '@nestjs/common';
import { randomBytes, randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { BUYER_WHATSAPP, type BuyerWhatsapp } from '../../shared/application/buyer-whatsapp.port';
import { INTEGRATION_STATUS, type IntegrationStatusRecorder } from '../../shared/application/integration-status.port';
import { STAFF_ALERTS, type StaffAlerts } from '../../shared/application/staff-alerts.port';
import { ENTITLEMENT_CHECKER, type EntitlementChecker } from '../../shared/application/entitlements.port';
import { TENANT_TRANSACTION_RUNNER, type TenantTransactionRunner } from '../../shared/application/tenant-transaction-runner.port';
import { ENV, type Env } from '../../shared/infrastructure/config/env';
import { trackIntegration } from '../../shared/infrastructure/observability/integration-status';
import { MetricsService } from '../../shared/infrastructure/observability/metrics';
import type { TenantDatabase } from '../../shared/infrastructure/persistence/tenant-database';
import { CUSTOMER_REPOSITORY, type CustomerRepository } from '../customers/application/ports';
import { CustomersModule } from '../customers/customers.module';
import { IdentityModule } from '../identity/identity.module';
import { AUDIT_LOGGER, type AuditLogger } from '../audit/application/audit';
import { ORDER_REPOSITORY, type OrderRepository } from '../orders/application/ports';
import { OrdersModule } from '../orders/orders.module';
import { CreatePaymentLink } from '../payments/application/payment-use-cases';
import { PaymentsModule } from '../payments/payments.module';
import { STORE_CATALOG_REPOSITORY, type StoreCatalogRepository } from '../storefront/application/ports';
import { StorefrontCheckout } from '../storefront/application/use-cases';
import { StorefrontModule } from '../storefront/storefront.module';
import { STORE_REPOSITORY, type StoreRepository } from '../tenancy/application/ports';
import { TenancyModule } from '../tenancy/tenancy.module';
import { AgentToolbox, RunAgentTurn } from './application/agent-runtime';
import { AiJobWorker } from './application/ai-job-worker';
import { WhatsappQuoteNotifier, type QuoteNotifier } from './application/quote-notifier';
import { type InstanceTokens, INSTANCE_TOKENS } from './application/instance-tokens';
import { MessagingModule } from './messaging.module';
import { HandleEvolutionWebhook } from './application/inbound-use-cases';
import {
  ApproveOrderRequest,
  ConnectChannel,
  CreateAgent,
  CreateChannel,
  DeleteAgent,
  DeleteChannel,
  GetConversationMessages,
  ListAgents,
  ListChannels,
  ListConversations,
  ListOrderRequests,
  GetOrderRequest,
  RejectOrderRequest,
  SendStaffMessage,
  SetConversationStatus,
  UpdateAgent,
  UpdateChannel,
} from './application/management-use-cases';
import {
  AGENT_REPOSITORY,
  AI_JOB_QUEUE,
  AI_JOB_REPOSITORY,
  CHANNEL_REPOSITORY,
  CONVERSATION_REPOSITORY,
  LLM_PROVIDER,
  MESSAGING_GATEWAY,
  ORDER_REQUEST_REPOSITORY,
  type AgentRepository,
  type AiJobQueue,
  type AiJobRepository,
  type ChannelRepository,
  type ConversationRepository,
  type LlmProvider,
  type MessagingGateway,
  type OrderRequestRepository,
} from './application/ports';
import {
  AgentsController,
  ChannelsController,
  ConversationsController,
  EvolutionWebhookController,
  OrderRequestsController,
} from './infrastructure/assistant.controllers';
import { DrizzleAiJobQueue, DrizzleAiJobRepository } from './infrastructure/drizzle-ai-job.repository';
import {
  DrizzleAgentRepository,
  DrizzleConversationRepository,
  DrizzleOrderRequestRepository,
} from './infrastructure/drizzle-assistant.repositories';
import { OpenAiCompatibleProvider } from './infrastructure/openai-provider';

type Runner = TenantTransactionRunner;
const AI_JOB_WORKER = Symbol('AiJobWorker');
const QUOTE_NOTIFIER = Symbol('QuoteNotifier');
const logger = new Logger('Assistant');
// Never log message contents or phone numbers. Connection failures often have an empty message: keep the class and code.
const describeError = (error: unknown): string => {
  if (!(error instanceof Error)) return 'unexpected error';
  const code = (error as { code?: unknown }).code;
  return [error.name, typeof code === 'string' ? code : '', error.message].filter(Boolean).join(' ');
};
const log = (message: string, error?: unknown) => logger.error(error === undefined ? message : `${message}: ${describeError(error)}`);

@Module({
  imports: [IdentityModule, StorefrontModule, OrdersModule, CustomersModule, TenancyModule, MessagingModule, PaymentsModule],
  controllers: [AgentsController, ChannelsController, ConversationsController, OrderRequestsController, EvolutionWebhookController],
  providers: [
    { provide: AGENT_REPOSITORY, useClass: DrizzleAgentRepository },
    { provide: CONVERSATION_REPOSITORY, useClass: DrizzleConversationRepository },
    { provide: ORDER_REQUEST_REPOSITORY, useClass: DrizzleOrderRequestRepository },
    {
      provide: LLM_PROVIDER,
      inject: [ENV, MetricsService, INTEGRATION_STATUS],
      useFactory: (env: Env, metrics: MetricsService, status: IntegrationStatusRecorder): LlmProvider | null =>
        env.LLM_API_KEY
          ? trackIntegration(
              new OpenAiCompatibleProvider({ apiKey: env.LLM_API_KEY, baseUrl: env.LLM_API_URL, defaultModel: env.LLM_MODEL, fetch: metrics.instrumentFetch('llm'), onUsage: (usage) => metrics.observeLlmUsage(usage) }),
              'llm',
              status,
            )
          : null,
    },
    {
      provide: AI_JOB_QUEUE,
      inject: [TENANT_TRANSACTION_RUNNER, ENV],
      useFactory: (db: TenantDatabase, env: Env): AiJobQueue => new DrizzleAiJobQueue(db, { debounceMs: env.AI_DEBOUNCE_MS, maxAttempts: env.AI_JOB_MAX_ATTEMPTS }),
    },
    { provide: AI_JOB_REPOSITORY, inject: [TENANT_TRANSACTION_RUNNER], useFactory: (db: TenantDatabase): AiJobRepository => new DrizzleAiJobRepository(db) },
    {
      provide: RunAgentTurn,
      inject: [
        TENANT_TRANSACTION_RUNNER, AGENT_REPOSITORY, CHANNEL_REPOSITORY, CONVERSATION_REPOSITORY, STORE_REPOSITORY,
        LLM_PROVIDER, MESSAGING_GATEWAY, STORE_CATALOG_REPOSITORY, StorefrontCheckout, CUSTOMER_REPOSITORY, ORDER_REPOSITORY, ORDER_REQUEST_REPOSITORY, STAFF_ALERTS,
        ENTITLEMENT_CHECKER, INSTANCE_TOKENS, BUYER_WHATSAPP, ENV,
      ],
      useFactory: (
        runner: Runner,
        agents: AgentRepository,
        channels: ChannelRepository,
        conversations: ConversationRepository,
        stores: StoreRepository,
        llm: LlmProvider | null,
        gateway: MessagingGateway,
        catalog: StoreCatalogRepository,
        checkout: StorefrontCheckout,
        customers: CustomerRepository,
        orders: OrderRepository,
        orderRequests: OrderRequestRepository,
        alerts: StaffAlerts,
        entitlements: EntitlementChecker,
        tokens: InstanceTokens,
        whatsapp: BuyerWhatsapp,
        env: Env,
      ) =>
        new RunAgentTurn({
          runner, agents, channels, conversations, stores, llm, gateway, log, alerts, entitlements, tokens, whatsapp, appUrl: env.APP_URL ?? null,
          toolbox: (ctx, enabled) =>
            new AgentToolbox({ runner, catalog, checkout, customers, orders, orderRequests, conversations, alerts, whatsapp, appUrl: env.APP_URL ?? null, log }, ctx, enabled),
        }),
    },
    {
      provide: AI_JOB_WORKER,
      inject: [TENANT_TRANSACTION_RUNNER, AI_JOB_REPOSITORY, RunAgentTurn, STAFF_ALERTS, ENV, MetricsService],
      useFactory: (runner: Runner, jobs: AiJobRepository, turn: RunAgentTurn, alerts: StaffAlerts, env: Env, metrics: MetricsService): AiJobWorker | null => {
        // Queue depth and age by status, read at scrape time (cross-tenant counts need the system scope)
        metrics.registerGauge('ponteguai_ai_jobs', 'AI jobs by status', ['status'], async (gauge) => {
          for (const stat of await runner.runAsSystem(() => jobs.stats(new Date()))) gauge.set({ status: stat.status }, stat.count);
        });
        metrics.registerGauge('ponteguai_ai_jobs_oldest_age_seconds', 'Age of the oldest AI job by status (queued: waiting; running: running time)', ['status'], async (gauge) => {
          for (const stat of await runner.runAsSystem(() => jobs.stats(new Date()))) if (stat.oldestAgeSeconds !== null) gauge.set({ status: stat.status }, stat.oldestAgeSeconds);
        });
        if (env.AI_WORKER_CONCURRENCY < 1) {
          logger.log('AI_WORKER_CONCURRENCY=0: this process does not run AI turns (queued jobs wait for a worker elsewhere)');
          return null;
        }
        return new AiJobWorker({
          runner,
          jobs,
          runTurn: (tenantId, conversationId) => turn.execute(tenantId, conversationId),
          onDead: (tenantId, conversationId) => turn.giveUp(tenantId, conversationId),
          alerts,
          log,
          workerId: `${hostname()}-${process.pid}-${randomBytes(3).toString('hex')}`,
          concurrency: env.AI_WORKER_CONCURRENCY,
          pollMs: env.AI_WORKER_POLL_MS,
          lockTimeoutMs: env.AI_JOB_LOCK_TIMEOUT_MS,
          backoffBaseMs: env.AI_JOB_BACKOFF_BASE_MS,
          backoffMaxMs: env.AI_JOB_BACKOFF_MAX_MS,
          onAttempt: ({ outcome, durationMs }) => metrics.observeAiJob(outcome, durationMs),
        });
      },
    },
    {
      provide: HandleEvolutionWebhook,
      inject: [TENANT_TRANSACTION_RUNNER, CHANNEL_REPOSITORY, AGENT_REPOSITORY, CONVERSATION_REPOSITORY, AI_JOB_QUEUE, STAFF_ALERTS],
      useFactory: (runner: Runner, channels: ChannelRepository, agents: AgentRepository, conversations: ConversationRepository, queue: AiJobQueue, alerts: StaffAlerts) =>
        new HandleEvolutionWebhook(runner, channels, agents, conversations, queue, undefined, alerts),
    },
    { provide: CreateAgent, inject: [TENANT_TRANSACTION_RUNNER, AGENT_REPOSITORY, AUDIT_LOGGER, ENTITLEMENT_CHECKER], useFactory: (r: Runner, a: AgentRepository, audit: AuditLogger, entitlements: EntitlementChecker) => new CreateAgent(r, a, undefined, audit, entitlements) },
    { provide: UpdateAgent, inject: [TENANT_TRANSACTION_RUNNER, AGENT_REPOSITORY, AUDIT_LOGGER], useFactory: (r: Runner, a: AgentRepository, audit: AuditLogger) => new UpdateAgent(r, a, undefined, audit) },
    { provide: ListAgents, inject: [TENANT_TRANSACTION_RUNNER, AGENT_REPOSITORY], useFactory: (r: Runner, a: AgentRepository) => new ListAgents(r, a) },
    { provide: DeleteAgent, inject: [TENANT_TRANSACTION_RUNNER, AGENT_REPOSITORY, AUDIT_LOGGER], useFactory: (r: Runner, a: AgentRepository, audit: AuditLogger) => new DeleteAgent(r, a, audit) },
    {
      provide: CreateChannel,
      inject: [TENANT_TRANSACTION_RUNNER, CHANNEL_REPOSITORY, MESSAGING_GATEWAY, ENV, AUDIT_LOGGER, ENTITLEMENT_CHECKER, INSTANCE_TOKENS],
      useFactory: (r: Runner, c: ChannelRepository, g: MessagingGateway, env: Env, audit: AuditLogger, entitlements: EntitlementChecker, tokens: InstanceTokens) =>
        new CreateChannel(r, c, g, env.PUBLIC_API_URL ?? null, undefined, audit, entitlements, tokens, env.EVOLUTION_INSTANCE_PREFIX ?? null),
    },
    { provide: ListChannels, inject: [TENANT_TRANSACTION_RUNNER, CHANNEL_REPOSITORY], useFactory: (r: Runner, c: ChannelRepository) => new ListChannels(r, c) },
    { provide: UpdateChannel, inject: [TENANT_TRANSACTION_RUNNER, CHANNEL_REPOSITORY, AUDIT_LOGGER], useFactory: (r: Runner, c: ChannelRepository, audit: AuditLogger) => new UpdateChannel(r, c, undefined, audit) },
    {
      provide: ConnectChannel,
      inject: [TENANT_TRANSACTION_RUNNER, CHANNEL_REPOSITORY, MESSAGING_GATEWAY, INSTANCE_TOKENS],
      useFactory: (r: Runner, c: ChannelRepository, g: MessagingGateway, tokens: InstanceTokens) => new ConnectChannel(r, c, g, undefined, tokens),
    },
    {
      provide: DeleteChannel,
      inject: [TENANT_TRANSACTION_RUNNER, CHANNEL_REPOSITORY, MESSAGING_GATEWAY, AUDIT_LOGGER],
      useFactory: (r: Runner, c: ChannelRepository, g: MessagingGateway, audit: AuditLogger) => new DeleteChannel(r, c, g, audit),
    },
    {
      provide: ListConversations,
      inject: [TENANT_TRANSACTION_RUNNER, CONVERSATION_REPOSITORY],
      useFactory: (r: Runner, c: ConversationRepository) => new ListConversations(r, c),
    },
    {
      provide: GetConversationMessages,
      inject: [TENANT_TRANSACTION_RUNNER, CONVERSATION_REPOSITORY],
      useFactory: (r: Runner, c: ConversationRepository) => new GetConversationMessages(r, c),
    },
    {
      provide: SendStaffMessage,
      inject: [TENANT_TRANSACTION_RUNNER, CONVERSATION_REPOSITORY, CHANNEL_REPOSITORY, MESSAGING_GATEWAY, AUDIT_LOGGER, INSTANCE_TOKENS],
      useFactory: (r: Runner, c: ConversationRepository, ch: ChannelRepository, g: MessagingGateway, audit: AuditLogger, tokens: InstanceTokens) =>
        new SendStaffMessage(r, c, ch, g, undefined, audit, tokens),
    },
    {
      provide: SetConversationStatus,
      inject: [TENANT_TRANSACTION_RUNNER, CONVERSATION_REPOSITORY, AI_JOB_QUEUE, AUDIT_LOGGER],
      useFactory: (r: Runner, c: ConversationRepository, queue: AiJobQueue, audit: AuditLogger) => new SetConversationStatus(r, c, queue, audit),
    },
    {
      provide: ListOrderRequests,
      inject: [TENANT_TRANSACTION_RUNNER, ORDER_REQUEST_REPOSITORY],
      useFactory: (r: Runner, o: OrderRequestRepository) => new ListOrderRequests(r, o),
    },
    {
      provide: QUOTE_NOTIFIER,
      inject: [TENANT_TRANSACTION_RUNNER, STORE_REPOSITORY, CreatePaymentLink, BUYER_WHATSAPP, CONVERSATION_REPOSITORY],
      useFactory: (r: Runner, stores: StoreRepository, links: CreatePaymentLink, whatsapp: BuyerWhatsapp, conversations: ConversationRepository): QuoteNotifier =>
        new WhatsappQuoteNotifier(r, stores, links, whatsapp, conversations, log, { newId: randomUUID, now: () => new Date() }),
    },
    {
      provide: ApproveOrderRequest,
      inject: [TENANT_TRANSACTION_RUNNER, ORDER_REQUEST_REPOSITORY, CUSTOMER_REPOSITORY, ORDER_REPOSITORY, AUDIT_LOGGER, QUOTE_NOTIFIER],
      useFactory: (r: Runner, o: OrderRequestRepository, c: CustomerRepository, orders: OrderRepository, audit: AuditLogger, quotes: QuoteNotifier) =>
        new ApproveOrderRequest(r, o, c, orders, undefined, audit, quotes),
    },
    {
      provide: GetOrderRequest,
      inject: [TENANT_TRANSACTION_RUNNER, ORDER_REQUEST_REPOSITORY],
      useFactory: (r: Runner, o: OrderRequestRepository) => new GetOrderRequest(r, o),
    },
    {
      provide: RejectOrderRequest,
      inject: [TENANT_TRANSACTION_RUNNER, ORDER_REQUEST_REPOSITORY, AUDIT_LOGGER],
      useFactory: (r: Runner, o: OrderRequestRepository, audit: AuditLogger) => new RejectOrderRequest(r, o, undefined, audit),
    },
  ],
  exports: [ListOrderRequests, GetOrderRequest, ApproveOrderRequest, RejectOrderRequest, MessagingModule],
})
export class AssistantModule implements OnApplicationBootstrap, BeforeApplicationShutdown {
  constructor(@Inject(AI_JOB_WORKER) private readonly worker: AiJobWorker | null) {}

  onApplicationBootstrap(): void {
    this.worker?.start();
  }

  // Stop claiming and let the turns in flight finish. Runs before the database pool is closed (onApplicationShutdown)
  async beforeApplicationShutdown(): Promise<void> {
    await this.worker?.stop();
  }
}
