import type { Page } from '../../../shared/domain/pagination';
import type { OrderReview, ReviewSummary } from '../domain/order-review';

/** A review as the store team reads it: who said it about which order. */
export interface ReviewListItem {
  id: string;
  storeId: string;
  storeName: string;
  orderId: string;
  /** Short reference shown to the buyer, e.g. `3F2A9C10`. */
  reference: string;
  /** The buyer's name, or null when it was erased (LGPD). */
  buyerName: string | null;
  rating: number;
  /** Null when the buyer left no comment, or when the buyer's data was erased. */
  comment: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface ReviewFilter {
  storeId?: string;
  orderId?: string;
  rating?: number;
}

export interface OrderReviewRepository {
  findByOrder(orderId: string): Promise<OrderReview | null>;
  /** Creates the review of an order, or replaces what the buyer said before (the order keeps one review). */
  save(input: { tenantId: string; storeId: string; orderId: string; rating: number; comment: string | null }, now: Date): Promise<OrderReview>;
  list(filter: ReviewFilter & { limit: number; offset: number }): Promise<Page<ReviewListItem>>;
  summary(filter: { storeId?: string }): Promise<ReviewSummary>;
  /** System scope: a review link names only the order, so the tenant is looked up before the tenant scope opens. */
  tenantOfOrder(orderId: string): Promise<string | null>;
}

export const ORDER_REVIEW_REPOSITORY = Symbol('OrderReviewRepository');
