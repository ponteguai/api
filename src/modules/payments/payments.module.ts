import { Logger, Module } from '@nestjs/common';
import { BUYER_WHATSAPP, type BuyerWhatsapp } from '../../shared/application/buyer-whatsapp.port';
import { EMAIL_SENDER, type EmailSender } from '../../shared/application/email-sender.port';
import { SECRET_VAULT, type SecretVault } from '../../shared/application/secret-vault.port';
import { TENANT_TRANSACTION_RUNNER, type TenantTransactionRunner } from '../../shared/application/tenant-transaction-runner.port';
import { ENV, type Env } from '../../shared/infrastructure/config/env';
import { MetricsService } from '../../shared/infrastructure/observability/metrics';
import { IdentityModule } from '../identity/identity.module';
import { MessagingModule } from '../assistant/messaging.module';
import { ORDER_REPOSITORY, type OrderRepository } from '../orders/application/ports';
import { NOTIFICATION_LEDGER, type NotificationLedger } from '../orders/application/shipment-notifications';
import { OrdersModule } from '../orders/orders.module';
import { AUDIT_LOGGER, type AuditLogger } from '../audit/application/audit';
import {
  GATEWAY_CREDENTIAL_REPOSITORY,
  PAYMENT_GATEWAY,
  PAYMENT_REPOSITORY,
  REFUND_NOTIFICATION_READER,
  REFUND_NOTIFIER,
  REFUND_REPOSITORY,
  WEBHOOK_EVENT_REPOSITORY,
  type GatewayCredentialRepository,
  type PaymentGateway,
  type PaymentRepository,
  type RefundNotificationReader,
  type RefundNotifier,
  type RefundRepository,
  type WebhookEventRepository,
} from './application/ports';
import { NotifyBuyerOfRefund } from './application/notify-buyer-of-refund';
import { ListOrderRefunds, RefundReconciler, RequestRefund, ResolveStuckRefund } from './application/refund-use-cases';
import { CreatePaymentLink, HandlePagarmeWebhook, ListOrderPayments } from './application/payment-use-cases';
import { GetGatewayCredentialStatus, SaveGatewayCredentials } from './application/use-cases';
import {
  DrizzleGatewayCredentialRepository,
  DrizzlePaymentRepository,
  DrizzleWebhookEventRepository,
} from './infrastructure/drizzle-gateway-credential.repository';
import { DrizzleRefundNotificationReader, DrizzleRefundRepository } from './infrastructure/drizzle-refund.repository';
import { PAYMENT_REMINDER_READER, RemindUnpaidOrders, type PaymentReminderReader } from './application/payment-reminders';
import { DrizzlePaymentReminderReader } from './infrastructure/drizzle-payment-reminders';
import { PaymentReminderScheduler } from './infrastructure/payment-reminder.scheduler';
import { PaymentCredentialsController } from './infrastructure/payment-credentials.controller';
import { OrderPaymentsController, PagarmeWebhookController } from './infrastructure/payments.controllers';
import { PagarmeGateway } from './infrastructure/pagarme-gateway';
import { OrderRefundsController } from './infrastructure/refunds.controller';

type Runner = TenantTransactionRunner;
const logger = new Logger('Payments');

@Module({
  imports: [IdentityModule, OrdersModule, MessagingModule],
  controllers: [PaymentCredentialsController, OrderPaymentsController, OrderRefundsController, PagarmeWebhookController],
  providers: [
    { provide: GATEWAY_CREDENTIAL_REPOSITORY, useClass: DrizzleGatewayCredentialRepository },
    { provide: PAYMENT_REPOSITORY, useClass: DrizzlePaymentRepository },
    { provide: WEBHOOK_EVENT_REPOSITORY, useClass: DrizzleWebhookEventRepository },
    { provide: REFUND_REPOSITORY, useClass: DrizzleRefundRepository },
    { provide: REFUND_NOTIFICATION_READER, useClass: DrizzleRefundNotificationReader },
    { provide: PAYMENT_REMINDER_READER, useClass: DrizzlePaymentReminderReader },
    {
      provide: PaymentReminderScheduler,
      inject: [ENV, TENANT_TRANSACTION_RUNNER, PAYMENT_REMINDER_READER, NOTIFICATION_LEDGER, BUYER_WHATSAPP],
      useFactory: (env: Env, runner: Runner, reader: PaymentReminderReader, ledger: NotificationLedger, whatsapp: BuyerWhatsapp): PaymentReminderScheduler => {
        // Without Evolution there is no channel to send from
        const available = env.PAYMENT_REMINDERS_ENABLED === 'true' && Boolean(env.EVOLUTION_API_URL && env.EVOLUTION_API_KEY);
        const job = available ? new RemindUnpaidOrders(runner, reader, ledger, whatsapp, (message) => logger.warn(message)) : null;
        return new PaymentReminderScheduler(job, env.PAYMENT_REMINDER_INTERVAL_SECONDS * 1000);
      },
    },
    {
      provide: REFUND_NOTIFIER,
      inject: [TENANT_TRANSACTION_RUNNER, REFUND_NOTIFICATION_READER, NOTIFICATION_LEDGER, EMAIL_SENDER, BUYER_WHATSAPP],
      useFactory: (runner: Runner, reader: RefundNotificationReader, ledger: NotificationLedger, sender: EmailSender, whatsapp: BuyerWhatsapp): RefundNotifier =>
        new NotifyBuyerOfRefund(runner, reader, ledger, sender, (message) => logger.warn(message), whatsapp),
    },
    {
      provide: RefundReconciler,
      inject: [REFUND_REPOSITORY, PAYMENT_REPOSITORY],
      useFactory: (refunds: RefundRepository, payments: PaymentRepository) => new RefundReconciler(refunds, payments),
    },
    {
      provide: RequestRefund,
      inject: [TENANT_TRANSACTION_RUNNER, ORDER_REPOSITORY, GATEWAY_CREDENTIAL_REPOSITORY, PAYMENT_REPOSITORY, REFUND_REPOSITORY, PAYMENT_GATEWAY, SECRET_VAULT, REFUND_NOTIFIER, AUDIT_LOGGER],
      useFactory: (
        runner: Runner,
        orders: OrderRepository,
        credentials: GatewayCredentialRepository,
        payments: PaymentRepository,
        refunds: RefundRepository,
        gateway: PaymentGateway,
        vault: SecretVault,
        notifier: RefundNotifier,
        audit: AuditLogger,
      ) => new RequestRefund(runner, orders, credentials, payments, refunds, gateway, vault, notifier, undefined, audit),
    },
    {
      provide: ListOrderRefunds,
      inject: [TENANT_TRANSACTION_RUNNER, ORDER_REPOSITORY, REFUND_REPOSITORY],
      useFactory: (runner: Runner, orders: OrderRepository, refunds: RefundRepository) => new ListOrderRefunds(runner, orders, refunds),
    },
    {
      provide: ResolveStuckRefund,
      inject: [TENANT_TRANSACTION_RUNNER, ORDER_REPOSITORY, PAYMENT_REPOSITORY, REFUND_REPOSITORY, REFUND_NOTIFIER, AUDIT_LOGGER],
      useFactory: (runner: Runner, orders: OrderRepository, payments: PaymentRepository, refunds: RefundRepository, notifier: RefundNotifier, audit: AuditLogger) =>
        new ResolveStuckRefund(runner, orders, payments, refunds, notifier, undefined, audit),
    },
    { provide: PAYMENT_GATEWAY, inject: [MetricsService], useFactory: (metrics: MetricsService) => new PagarmeGateway({ fetch: metrics.instrumentFetch('pagarme') }) },
    {
      provide: SaveGatewayCredentials,
      inject: [TENANT_TRANSACTION_RUNNER, GATEWAY_CREDENTIAL_REPOSITORY, SECRET_VAULT, ENV, AUDIT_LOGGER],
      useFactory: (runner: Runner, credentials: GatewayCredentialRepository, vault: SecretVault, env: Env, audit: AuditLogger) =>
        new SaveGatewayCredentials(runner, credentials, vault, env.PUBLIC_API_URL ?? null, undefined, undefined, audit),
    },
    {
      provide: GetGatewayCredentialStatus,
      inject: [TENANT_TRANSACTION_RUNNER, GATEWAY_CREDENTIAL_REPOSITORY],
      useFactory: (runner: Runner, credentials: GatewayCredentialRepository) =>
        new GetGatewayCredentialStatus(runner, credentials),
    },
    {
      provide: CreatePaymentLink,
      inject: [TENANT_TRANSACTION_RUNNER, ORDER_REPOSITORY, GATEWAY_CREDENTIAL_REPOSITORY, PAYMENT_REPOSITORY, PAYMENT_GATEWAY, SECRET_VAULT, AUDIT_LOGGER],
      useFactory: (
        runner: Runner,
        orders: OrderRepository,
        credentials: GatewayCredentialRepository,
        payments: PaymentRepository,
        gateway: PaymentGateway,
        vault: SecretVault,
        audit: AuditLogger,
      ) => new CreatePaymentLink(runner, orders, credentials, payments, gateway, vault, undefined, audit),
    },
    {
      provide: ListOrderPayments,
      inject: [TENANT_TRANSACTION_RUNNER, PAYMENT_REPOSITORY],
      useFactory: (runner: Runner, payments: PaymentRepository) => new ListOrderPayments(runner, payments),
    },
    {
      provide: HandlePagarmeWebhook,
      inject: [
        TENANT_TRANSACTION_RUNNER,
        ORDER_REPOSITORY,
        GATEWAY_CREDENTIAL_REPOSITORY,
        PAYMENT_REPOSITORY,
        WEBHOOK_EVENT_REPOSITORY,
        PAYMENT_GATEWAY,
        SECRET_VAULT,
        RefundReconciler,
        REFUND_NOTIFIER,
        AUDIT_LOGGER,
      ],
      useFactory: (
        runner: Runner,
        orders: OrderRepository,
        credentials: GatewayCredentialRepository,
        payments: PaymentRepository,
        events: WebhookEventRepository,
        gateway: PaymentGateway,
        vault: SecretVault,
        reconciler: RefundReconciler,
        notifier: RefundNotifier,
        audit: AuditLogger,
      ) => new HandlePagarmeWebhook(runner, orders, credentials, payments, events, gateway, vault, undefined, reconciler, notifier, audit),
    },
  ],
  exports: [CreatePaymentLink, PAYMENT_REPOSITORY, REFUND_REPOSITORY, GATEWAY_CREDENTIAL_REPOSITORY, ResolveStuckRefund, ListOrderPayments, ListOrderRefunds],
})
export class PaymentsModule {}
