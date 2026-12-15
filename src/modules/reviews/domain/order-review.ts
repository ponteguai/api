import { createHmac, timingSafeEqual } from 'node:crypto';
import { ValidationError } from '../../../shared/domain/errors';
import { isUuid } from '../../../shared/domain/validation';

export const MIN_RATING = 1;
export const MAX_RATING = 5;
export const MAX_REVIEW_COMMENT = 1000;

/** What a buyer said about an order once it arrived: 1 to 5 stars and an optional comment. One per order. */
export interface OrderReview {
  id: string;
  tenantId: string;
  storeId: string;
  orderId: string;
  rating: number;
  comment: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export function parseRating(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < MIN_RATING || value > MAX_RATING) {
    throw new ValidationError(`rating must be a whole number from ${MIN_RATING} to ${MAX_RATING}`);
  }
  return value;
}

// Control characters other than the line break and the tab never belong in a comment
const CONTROL_RE = /(?![\n\t])\p{Cc}/gu;

/** Plain text, trimmed, with at most one blank line in a row; blank means no comment. */
export function parseComment(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new ValidationError('comment must be text');
  const text = value.replace(/\r\n?/g, '\n').replace(CONTROL_RE, '').replace(/\n{3,}/g, '\n\n').trim();
  if (text.length > MAX_REVIEW_COMMENT) throw new ValidationError(`comment must have at most ${MAX_REVIEW_COMMENT} characters`);
  return text === '' ? null : text;
}

/** An order can be rated once something was delivered (or the owner closed it as completed). Cancelled orders never can. */
export function canReviewOrder(order: { status: string; shipments: readonly { status: string }[] }): boolean {
  if (order.status === 'cancelled') return false;
  return order.status === 'completed' || order.shipments.some((shipment) => shipment.status === 'delivered');
}

const SIGNATURE_LENGTH = 22;

function signature(orderId: string, key: Buffer): string {
  return createHmac('sha256', key).update(`order-review:${orderId}`).digest('base64url').slice(0, SIGNATURE_LENGTH);
}

/**
 * The code in a review link: the order id and a signature of it, so the link needs no stored token and nothing can be
 * guessed from an id alone. It only lets someone rate that one order (and read what the store name and reference are).
 */
export function reviewCodeFor(orderId: string, key: Buffer): string {
  return `${orderId}.${signature(orderId, key)}`;
}

/** The order id of a valid code, or null for anything that was not issued by `reviewCodeFor`. */
export function orderIdFromReviewCode(code: unknown, key: Buffer): string | null {
  if (typeof code !== 'string' || code.length > 80) return null;
  const [orderId, given, ...rest] = code.split('.');
  if (!orderId || !given || rest.length > 0 || !isUuid(orderId) || given.length !== SIGNATURE_LENGTH) return null;
  const expected = Buffer.from(signature(orderId, key));
  const actual = Buffer.from(given);
  return actual.length === expected.length && timingSafeEqual(actual, expected) ? orderId : null;
}

export interface ReviewSummary {
  count: number;
  /** Mean of the ratings with one decimal; null when there are none. */
  average: number | null;
  /** Reviews per star, from 1 to 5. */
  distribution: Record<'1' | '2' | '3' | '4' | '5', number>;
}

export function summarizeRatings(ratings: readonly number[]): ReviewSummary {
  const distribution = { '1': 0, '2': 0, '3': 0, '4': 0, '5': 0 };
  for (const rating of ratings) distribution[String(rating) as keyof typeof distribution] += 1;
  const count = ratings.length;
  const average = count === 0 ? null : Math.round((ratings.reduce((sum, rating) => sum + rating, 0) / count) * 10) / 10;
  return { count, average, distribution };
}

/** What the buyer sees on the review page and in the tracking page: who they are rating and what they already said. */
export interface ReviewForm {
  store: { name: string; slug: string };
  reference: string;
  /** False until the order is delivered (and for cancelled orders): the form is not offered. */
  canReview: boolean;
  review: { rating: number; comment: string | null; updatedAt: Date } | null;
}
