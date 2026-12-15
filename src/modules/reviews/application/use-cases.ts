import type { TenantTransactionRunner } from '../../../shared/application/tenant-transaction-runner.port';
import { BusinessRuleError, NotFoundError, ValidationError } from '../../../shared/domain/errors';
import type { Page } from '../../../shared/domain/pagination';
import { assertUuid } from '../../../shared/domain/validation';
import type { OrderRepository } from '../../orders/application/ports';
import type { StoreRepository } from '../../tenancy/application/ports';
import { canReviewOrder, orderIdFromReviewCode, parseComment, parseRating, MAX_RATING, MIN_RATING, type ReviewForm, type ReviewSummary } from '../domain/order-review';
import type { OrderReviewRepository, ReviewListItem } from './ports';

/** How a buyer names the order they are rating: the token of their tracking link, or the code of a review link. */
export type ReviewReference = { token: unknown } | { code: unknown };

/** What resolves a tracking token to its order (the storefront's `OrderAccess`). */
export interface OrderTokenResolver {
  resolve(token: unknown): Promise<{ orderId: string; tenantId: string }>;
}

/** Turns what the buyer holds into the order (and tenant) they may rate. Anything invalid is "not found". */
export class ReviewAccess {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly reviews: Pick<OrderReviewRepository, 'tenantOfOrder'>,
    private readonly tokens: OrderTokenResolver,
    private readonly codeKey: Buffer,
  ) {}

  async resolve(reference: ReviewReference): Promise<{ orderId: string; tenantId: string }> {
    if ('token' in reference) return this.tokens.resolve(reference.token);
    const orderId = orderIdFromReviewCode(reference.code, this.codeKey);
    if (!orderId) throw new NotFoundError('Order');
    const tenantId = await this.runner.runAsSystem(() => this.reviews.tenantOfOrder(orderId));
    if (!tenantId) throw new NotFoundError('Order');
    return { orderId, tenantId };
  }
}

/** The review page of a buyer: who they rate, whether the order can be rated yet, and what they said before. */
export class GetReviewForm {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly access: ReviewAccess,
    private readonly orders: OrderRepository,
    private readonly stores: StoreRepository,
    private readonly reviews: OrderReviewRepository,
  ) {}

  async execute(reference: ReviewReference): Promise<ReviewForm> {
    const { orderId, tenantId } = await this.access.resolve(reference);
    return this.runner.run(tenantId, async () => (await this.load(orderId)).form);
  }

  /** Shared with `SubmitOrderReview`: the order, its store and the form built from them. */
  async load(orderId: string) {
    const order = await this.orders.findById(orderId);
    if (!order) throw new NotFoundError('Order');
    const snapshot = order.toSnapshot();
    const store = await this.stores.findById(snapshot.storeId);
    const review = await this.reviews.findByOrder(orderId);
    const form: ReviewForm = {
      store: { name: store?.name ?? '', slug: store?.slug ?? '' },
      reference: snapshot.id.slice(0, 8).toUpperCase(),
      canReview: canReviewOrder(snapshot),
      review: review ? { rating: review.rating, comment: review.comment, updatedAt: review.updatedAt } : null,
    };
    return { form, storeId: snapshot.storeId, tenantId: snapshot.tenantId };
  }
}

/** The buyer rates a delivered order. Rating again replaces what they said: an order keeps one review. */
export class SubmitOrderReview {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly access: ReviewAccess,
    private readonly form: GetReviewForm,
    private readonly reviews: OrderReviewRepository,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async execute(reference: ReviewReference, input: { rating: unknown; comment?: unknown }): Promise<ReviewForm> {
    const rating = parseRating(input.rating);
    const comment = parseComment(input.comment);
    const { orderId, tenantId } = await this.access.resolve(reference);
    return this.runner.run(tenantId, async () => {
      const loaded = await this.form.load(orderId);
      if (!loaded.form.canReview) throw new BusinessRuleError('the order can be rated once it has been delivered');
      const saved = await this.reviews.save({ tenantId, storeId: loaded.storeId, orderId, rating, comment }, this.now());
      return { ...loaded.form, review: { rating: saved.rating, comment: saved.comment, updatedAt: saved.updatedAt } };
    });
  }
}

export interface ReviewQuery {
  storeId?: string;
  orderId?: string;
  rating?: number;
  limit?: number;
  offset?: number;
}

/** The store team's list of reviews, newest first. */
export class ListOrderReviews {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly reviews: OrderReviewRepository,
  ) {}

  async execute(tenantId: string, query: ReviewQuery = {}): Promise<Page<ReviewListItem>> {
    if (query.storeId !== undefined) assertUuid(query.storeId, 'storeId');
    if (query.orderId !== undefined) assertUuid(query.orderId, 'orderId');
    if (query.rating !== undefined && (!Number.isInteger(query.rating) || query.rating < MIN_RATING || query.rating > MAX_RATING)) {
      throw new ValidationError(`rating must be a whole number from ${MIN_RATING} to ${MAX_RATING}`);
    }
    const limit = Math.min(Math.max(query.limit ?? 25, 1), 100);
    const offset = Math.max(query.offset ?? 0, 0);
    return this.runner.run(tenantId, () => this.reviews.list({ storeId: query.storeId, orderId: query.orderId, rating: query.rating, limit, offset }));
  }
}

/** How many reviews, the average and the count per star, for one store or all of them. */
export class GetReviewSummary {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly reviews: OrderReviewRepository,
  ) {}

  async execute(tenantId: string, query: { storeId?: string } = {}): Promise<ReviewSummary> {
    if (query.storeId !== undefined) assertUuid(query.storeId, 'storeId');
    return this.runner.run(tenantId, () => this.reviews.summary({ storeId: query.storeId }));
  }
}
