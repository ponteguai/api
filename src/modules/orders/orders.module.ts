import { Logger, Module } from '@nestjs/common';
import { BUYER_WHATSAPP, type BuyerWhatsapp } from '../../shared/application/buyer-whatsapp.port';
import { EMAIL_SENDER, type EmailSender } from '../../shared/application/email-sender.port';
import { SECRET_VAULT, type SecretVault } from '../../shared/application/secret-vault.port';
import { TENANT_TRANSACTION_RUNNER, type TenantTransactionRunner } from '../../shared/application/tenant-transaction-runner.port';
import { ENV, type Env } from '../../shared/infrastructure/config/env';
import { IdentityModule } from '../identity/identity.module';
import { MessagingModule } from '../assistant/messaging.module';
import { AUDIT_LOGGER, type AuditLogger } from '../audit/application/audit';
import { GATEWAY_CREDENTIAL_REPOSITORY, type GatewayCredentialRepository } from '../payments/application/ports';
import { DrizzleGatewayCredentialRepository } from '../payments/infrastructure/drizzle-gateway-credential.repository';
import { GetCarrierCredentialStatus, ReadCarrierCredentials, SaveCarrierCredentials } from './application/carrier-credentials';
import { CARRIER_REGISTRY, CarrierRegistry, defaultGateways } from './application/carrier-gateway';
import { CarrierTrackingSync } from './application/carrier-sync';
import { NotifyBuyerOfShipment } from './application/notify-buyer-of-shipment';
import { ORDERING_CATALOG, ORDER_REPOSITORY, type OrderRepository, type OrderingCatalog } from './application/ports';
import { ListShipmentEvents, RecordCarrierEvents, RecordShipmentNote, SHIPMENT_EVENT_REPOSITORY, type ShipmentEventRepository } from './application/shipment-events';
import {
  NOTIFICATION_LEDGER,
  SHIPMENT_NOTIFICATION_READER,
  SHIPMENT_NOTIFIER,
  type NotificationLedger,
  type ShipmentNotificationReader,
  type ShipmentNotifier,
} from './application/shipment-notifications';
import {
  AddShipment,
  CancelOrder,
  CreateOrder,
  GetOrder,
  ListOrders,
  MarkOrderPaid,
  UpdateOrder,
  UpdateShipment,
} from './application/use-cases';
import { DrizzleOrderRepository, DrizzleOrderingCatalog } from './infrastructure/drizzle-order.repository';
import { DrizzleNotificationLedger, DrizzleShipmentNotificationReader } from './infrastructure/drizzle-notifications';
import { DrizzleShipmentEventRepository } from './infrastructure/drizzle-shipment-events';
import { CarrierWebhookController } from './infrastructure/carrier-webhook.controller';
import { CarrierSyncScheduler } from './infrastructure/carrier-sync.scheduler';
import { CarriersController, OrdersController } from './infrastructure/orders.controller';

type Runner = TenantTransactionRunner;
const logger = new Logger('Orders');

function useCase<T>(token: new (...args: never[]) => T, factory: (runner: Runner, orders: OrderRepository, catalog: OrderingCatalog, audit: AuditLogger) => T) {
  return {
    provide: token,
    inject: [TENANT_TRANSACTION_RUNNER, ORDER_REPOSITORY, ORDERING_CATALOG, AUDIT_LOGGER],
    useFactory: factory,
  };
}

@Module({
  imports: [IdentityModule, MessagingModule],
  controllers: [OrdersController, CarriersController, CarrierWebhookController],
  providers: [
    { provide: ORDER_REPOSITORY, useClass: DrizzleOrderRepository },
    { provide: ORDERING_CATALOG, useClass: DrizzleOrderingCatalog },
    { provide: SHIPMENT_NOTIFICATION_READER, useClass: DrizzleShipmentNotificationReader },
    { provide: NOTIFICATION_LEDGER, useClass: DrizzleNotificationLedger },
    { provide: SHIPMENT_EVENT_REPOSITORY, useClass: DrizzleShipmentEventRepository },
    // To plug a carrier integration in: add its gateway here (see the README, "How to add a carrier integration")
    { provide: CARRIER_REGISTRY, useFactory: (): CarrierRegistry => new CarrierRegistry([...defaultGateways()]) },
    { provide: GATEWAY_CREDENTIAL_REPOSITORY, useClass: DrizzleGatewayCredentialRepository },
    {
      provide: SHIPMENT_NOTIFIER,
      inject: [TENANT_TRANSACTION_RUNNER, SHIPMENT_NOTIFICATION_READER, NOTIFICATION_LEDGER, EMAIL_SENDER, BUYER_WHATSAPP],
      useFactory: (runner: Runner, reader: ShipmentNotificationReader, ledger: NotificationLedger, sender: EmailSender, whatsapp: BuyerWhatsapp): ShipmentNotifier =>
        new NotifyBuyerOfShipment(runner, reader, ledger, sender, (message) => logger.warn(message), whatsapp),
    },
    useCase(CreateOrder, (runner, orders, catalog, audit) => new CreateOrder(runner, orders, catalog, undefined, audit)),
    useCase(MarkOrderPaid, (runner, orders, _catalog, audit) => new MarkOrderPaid(runner, orders, undefined, audit)),
    useCase(UpdateOrder, (runner, orders, _catalog, audit) => new UpdateOrder(runner, orders, undefined, audit)),
    useCase(CancelOrder, (runner, orders, _catalog, audit) => new CancelOrder(runner, orders, undefined, audit)),
    {
      provide: AddShipment,
      inject: [TENANT_TRANSACTION_RUNNER, ORDER_REPOSITORY, CARRIER_REGISTRY, SHIPMENT_EVENT_REPOSITORY, AUDIT_LOGGER],
      useFactory: (runner: Runner, orders: OrderRepository, carriers: CarrierRegistry, events: ShipmentEventRepository, audit: AuditLogger) => new AddShipment(runner, orders, undefined, carriers, events, audit),
    },
    {
      provide: UpdateShipment,
      inject: [TENANT_TRANSACTION_RUNNER, ORDER_REPOSITORY, SHIPMENT_NOTIFIER, CARRIER_REGISTRY, SHIPMENT_EVENT_REPOSITORY, AUDIT_LOGGER],
      useFactory: (runner: Runner, orders: OrderRepository, notifier: ShipmentNotifier, carriers: CarrierRegistry, events: ShipmentEventRepository, audit: AuditLogger) =>
        new UpdateShipment(runner, orders, undefined, notifier, carriers, events, audit),
    },
    {
      provide: RecordShipmentNote,
      inject: [TENANT_TRANSACTION_RUNNER, ORDER_REPOSITORY, SHIPMENT_EVENT_REPOSITORY, AUDIT_LOGGER],
      useFactory: (runner: Runner, orders: OrderRepository, events: ShipmentEventRepository, audit: AuditLogger) => new RecordShipmentNote(runner, orders, events, undefined, audit),
    },
    {
      provide: ListShipmentEvents,
      inject: [TENANT_TRANSACTION_RUNNER, ORDER_REPOSITORY, SHIPMENT_EVENT_REPOSITORY],
      useFactory: (runner: Runner, orders: OrderRepository, events: ShipmentEventRepository) => new ListShipmentEvents(runner, orders, events),
    },
    {
      provide: RecordCarrierEvents,
      inject: [TENANT_TRANSACTION_RUNNER, ORDER_REPOSITORY, SHIPMENT_EVENT_REPOSITORY, CARRIER_REGISTRY, SHIPMENT_NOTIFIER, AUDIT_LOGGER],
      useFactory: (runner: Runner, orders: OrderRepository, events: ShipmentEventRepository, carriers: CarrierRegistry, notifier: ShipmentNotifier, audit: AuditLogger) =>
        new RecordCarrierEvents(runner, orders, events, carriers, notifier, undefined, audit),
    },
    {
      provide: SaveCarrierCredentials,
      inject: [TENANT_TRANSACTION_RUNNER, GATEWAY_CREDENTIAL_REPOSITORY, SECRET_VAULT, CARRIER_REGISTRY],
      useFactory: (runner: Runner, credentials: GatewayCredentialRepository, vault: SecretVault, carriers: CarrierRegistry) => new SaveCarrierCredentials(runner, credentials, vault, carriers),
    },
    {
      provide: GetCarrierCredentialStatus,
      inject: [TENANT_TRANSACTION_RUNNER, GATEWAY_CREDENTIAL_REPOSITORY],
      useFactory: (runner: Runner, credentials: GatewayCredentialRepository) => new GetCarrierCredentialStatus(runner, credentials),
    },
    {
      provide: ReadCarrierCredentials,
      inject: [TENANT_TRANSACTION_RUNNER, GATEWAY_CREDENTIAL_REPOSITORY, SECRET_VAULT],
      useFactory: (runner: Runner, credentials: GatewayCredentialRepository, vault: SecretVault) => new ReadCarrierCredentials(runner, credentials, vault),
    },
    {
      provide: CarrierTrackingSync,
      inject: [ENV, TENANT_TRANSACTION_RUNNER, CARRIER_REGISTRY, SHIPMENT_EVENT_REPOSITORY, ReadCarrierCredentials, RecordCarrierEvents],
      useFactory: (env: Env, runner: Runner, registry: CarrierRegistry, events: ShipmentEventRepository, credentials: ReadCarrierCredentials, record: RecordCarrierEvents) =>
        new CarrierTrackingSync({ runner, registry, events, credentials, record, staleAfterMs: Math.max(env.CARRIER_SYNC_INTERVAL_MS, 60_000), batchSize: env.CARRIER_SYNC_BATCH_SIZE, log: (message) => logger.warn(message) }),
    },
    {
      provide: CarrierSyncScheduler,
      inject: [ENV, CarrierTrackingSync],
      useFactory: (env: Env, sync: CarrierTrackingSync) => new CarrierSyncScheduler(sync, env.CARRIER_SYNC_INTERVAL_MS),
    },
    useCase(GetOrder, (runner, orders) => new GetOrder(runner, orders)),
    useCase(ListOrders, (runner, orders) => new ListOrders(runner, orders)),
  ],
  exports: [
    ORDER_REPOSITORY,
    SHIPMENT_EVENT_REPOSITORY,
    CARRIER_REGISTRY,
    SHIPMENT_NOTIFIER,
    NOTIFICATION_LEDGER,
    ListOrders,
    GetOrder,
    MarkOrderPaid,
    CancelOrder,
    AddShipment,
    UpdateShipment,
    RecordShipmentNote,
    ListShipmentEvents,
  ],
})
export class OrdersModule {}
