import { createHmac } from 'node:crypto';
import { Logger, Module } from '@nestjs/common';
import { BUYER_WHATSAPP, type BuyerWhatsapp } from '../../shared/application/buyer-whatsapp.port';
import { EMAIL_SENDER, type EmailSender } from '../../shared/application/email-sender.port';
import { TENANT_TRANSACTION_RUNNER, type TenantTransactionRunner } from '../../shared/application/tenant-transaction-runner.port';
import { ENV, type Env } from '../../shared/infrastructure/config/env';
import { MessagingModule } from '../assistant/messaging.module';
import { IdentityModule } from '../identity/identity.module';
import { ORDER_REPOSITORY, type OrderRepository } from '../orders/application/ports';
import { NOTIFICATION_LEDGER, type NotificationLedger } from '../orders/application/shipment-notifications';
import { OrdersModule } from '../orders/orders.module';
import { OrderAccess } from '../storefront/application/use-cases';
import { StorefrontModule } from '../storefront/storefront.module';
import { STORE_REPOSITORY, type StoreRepository } from '../tenancy/application/ports';
import { TenancyModule } from '../tenancy/tenancy.module';
import { ORDER_REVIEW_REPOSITORY, type OrderReviewRepository } from './application/ports';
import { REVIEW_REQUEST_READER, RequestOrderReviews, type ReviewRequestReader } from './application/request-order-reviews';
import { GetReviewForm, GetReviewSummary, ListOrderReviews, ReviewAccess, SubmitOrderReview } from './application/use-cases';
import { DrizzleOrderReviewRepository, DrizzleReviewRequestReader } from './infrastructure/drizzle-reviews';
import { ReviewRequestScheduler } from './infrastructure/review-request.scheduler';
import { PublicReviewsController, ReviewsController } from './infrastructure/reviews.controllers';
import { TenantDatabase } from '../../shared/infrastructure/persistence/tenant-database';

type Runner = TenantTransactionRunner;
const logger = new Logger('Reviews');

/** The key that signs review links, derived from the master key so no new secret has to be kept. */
const REVIEW_CODE_KEY = Symbol('ReviewCodeKey');

@Module({
  imports: [IdentityModule, OrdersModule, TenancyModule, StorefrontModule, MessagingModule],
  controllers: [ReviewsController, PublicReviewsController],
  providers: [
    { provide: ORDER_REVIEW_REPOSITORY, useClass: DrizzleOrderReviewRepository },
    { provide: REVIEW_CODE_KEY, inject: [ENV], useFactory: (env: Env): Buffer => createHmac('sha256', Buffer.from(env.MASTER_KEY, 'base64')).update('order-review-link-v1').digest() },
    {
      provide: REVIEW_REQUEST_READER,
      inject: [TenantDatabase, ENV],
      useFactory: (db: TenantDatabase, env: Env): ReviewRequestReader => new DrizzleReviewRequestReader(db, env.PLATFORM_DOMAIN ?? null),
    },
    {
      provide: ReviewAccess,
      inject: [TENANT_TRANSACTION_RUNNER, ORDER_REVIEW_REPOSITORY, OrderAccess, REVIEW_CODE_KEY],
      useFactory: (runner: Runner, reviews: OrderReviewRepository, tokens: OrderAccess, key: Buffer) => new ReviewAccess(runner, reviews, tokens, key),
    },
    {
      provide: GetReviewForm,
      inject: [TENANT_TRANSACTION_RUNNER, ReviewAccess, ORDER_REPOSITORY, STORE_REPOSITORY, ORDER_REVIEW_REPOSITORY],
      useFactory: (runner: Runner, access: ReviewAccess, orders: OrderRepository, stores: StoreRepository, reviews: OrderReviewRepository) =>
        new GetReviewForm(runner, access, orders, stores, reviews),
    },
    {
      provide: SubmitOrderReview,
      inject: [TENANT_TRANSACTION_RUNNER, ReviewAccess, GetReviewForm, ORDER_REVIEW_REPOSITORY],
      useFactory: (runner: Runner, access: ReviewAccess, form: GetReviewForm, reviews: OrderReviewRepository) => new SubmitOrderReview(runner, access, form, reviews),
    },
    {
      provide: ListOrderReviews,
      inject: [TENANT_TRANSACTION_RUNNER, ORDER_REVIEW_REPOSITORY],
      useFactory: (runner: Runner, reviews: OrderReviewRepository) => new ListOrderReviews(runner, reviews),
    },
    {
      provide: GetReviewSummary,
      inject: [TENANT_TRANSACTION_RUNNER, ORDER_REVIEW_REPOSITORY],
      useFactory: (runner: Runner, reviews: OrderReviewRepository) => new GetReviewSummary(runner, reviews),
    },
    {
      provide: ReviewRequestScheduler,
      inject: [ENV, TENANT_TRANSACTION_RUNNER, REVIEW_REQUEST_READER, NOTIFICATION_LEDGER, EMAIL_SENDER, BUYER_WHATSAPP, REVIEW_CODE_KEY],
      useFactory: (env: Env, runner: Runner, reader: ReviewRequestReader, ledger: NotificationLedger, sender: EmailSender, whatsapp: BuyerWhatsapp, key: Buffer): ReviewRequestScheduler =>
        new ReviewRequestScheduler(new RequestOrderReviews(runner, reader, ledger, sender, whatsapp, key, (message) => logger.warn(message)), env.REVIEW_REQUEST_INTERVAL_SECONDS * 1000),
    },
  ],
  exports: [ORDER_REVIEW_REPOSITORY, ListOrderReviews, GetReviewSummary],
})
export class ReviewsModule {}
