import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, gte, lte, ne, notExists, or, sql } from 'drizzle-orm';
import * as schema from '../../../shared/infrastructure/persistence/schema';
import { TenantDatabase } from '../../../shared/infrastructure/persistence/tenant-database';
import type { Page } from '../../../shared/domain/pagination';
import { summarizeRatings, type OrderReview, type ReviewSummary } from '../domain/order-review';
import type { OrderReviewRepository, ReviewFilter, ReviewListItem } from '../application/ports';
import type { ReviewChannel, ReviewRequestCandidate, ReviewRequestContext, ReviewRequestReader } from '../application/request-order-reviews';

const toReview = (row: typeof schema.orderReviews.$inferSelect): OrderReview => ({ ...row });

@Injectable()
export class DrizzleOrderReviewRepository implements OrderReviewRepository {
  constructor(@Inject(TenantDatabase) private readonly db: TenantDatabase) {}

  async findByOrder(orderId: string): Promise<OrderReview | null> {
    const [row] = await this.db.tx.select().from(schema.orderReviews).where(eq(schema.orderReviews.orderId, orderId));
    return row ? toReview(row) : null;
  }

  async save(input: { tenantId: string; storeId: string; orderId: string; rating: number; comment: string | null }, now: Date): Promise<OrderReview> {
    const [row] = await this.db.tx
      .insert(schema.orderReviews)
      .values({ ...input, createdAt: now, updatedAt: now })
      .onConflictDoUpdate({ target: schema.orderReviews.orderId, set: { rating: input.rating, comment: input.comment, updatedAt: now } })
      .returning();
    return toReview(row!);
  }

  async list({ storeId, orderId, rating, limit, offset }: ReviewFilter & { limit: number; offset: number }): Promise<Page<ReviewListItem>> {
    const where = and(
      storeId ? eq(schema.orderReviews.storeId, storeId) : undefined,
      orderId ? eq(schema.orderReviews.orderId, orderId) : undefined,
      rating ? eq(schema.orderReviews.rating, rating) : undefined,
    );
    const rows = await this.db.tx
      .select({
        id: schema.orderReviews.id,
        storeId: schema.orderReviews.storeId,
        storeName: schema.stores.name,
        orderId: schema.orderReviews.orderId,
        buyerName: schema.customers.name,
        erasedAt: schema.customers.erasedAt,
        rating: schema.orderReviews.rating,
        comment: schema.orderReviews.comment,
        createdAt: schema.orderReviews.createdAt,
        updatedAt: schema.orderReviews.updatedAt,
      })
      .from(schema.orderReviews)
      .innerJoin(schema.orders, eq(schema.orders.id, schema.orderReviews.orderId))
      .innerJoin(schema.customers, eq(schema.customers.id, schema.orders.customerId))
      .innerJoin(schema.stores, eq(schema.stores.id, schema.orderReviews.storeId))
      .where(where)
      .orderBy(desc(schema.orderReviews.createdAt), desc(schema.orderReviews.id))
      .limit(limit)
      .offset(offset);
    const [{ total }] = await this.db.tx.select({ total: sql<number>`count(*)::int` }).from(schema.orderReviews).where(where) as [{ total: number }];
    return {
      total,
      items: rows.map((row) => ({
        id: row.id,
        storeId: row.storeId,
        storeName: row.storeName,
        orderId: row.orderId,
        reference: row.orderId.slice(0, 8).toUpperCase(),
        // An erased buyer leaves neither a name nor what they wrote
        buyerName: row.erasedAt ? null : row.buyerName,
        rating: row.rating,
        comment: row.erasedAt ? null : row.comment,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      })),
    };
  }

  async summary({ storeId }: { storeId?: string }): Promise<ReviewSummary> {
    const rows = await this.db.tx
      .select({ rating: schema.orderReviews.rating, count: sql<number>`count(*)::int` })
      .from(schema.orderReviews)
      .where(storeId ? eq(schema.orderReviews.storeId, storeId) : undefined)
      .groupBy(schema.orderReviews.rating);
    return summarizeRatings(rows.flatMap((row) => Array.from({ length: row.count }, () => row.rating)));
  }

  async tenantOfOrder(orderId: string): Promise<string | null> {
    const [row] = await this.db.tx.select({ tenantId: schema.orders.tenantId }).from(schema.orders).where(eq(schema.orders.id, orderId));
    return row?.tenantId ?? null;
  }
}

const KINDS: Record<ReviewChannel, 'review_request' | 'review_request_whatsapp'> = { email: 'review_request', whatsapp: 'review_request_whatsapp' };

@Injectable()
export class DrizzleReviewRequestReader implements ReviewRequestReader {
  /** `platformDomain`: where stores without their own address live (`<domain>/<slug>`). */
  constructor(
    @Inject(TenantDatabase) private readonly db: TenantDatabase,
    private readonly platformDomain: string | null = null,
  ) {}

  // Runs in the system scope, where orders, shipments, stores and tenants are readable across tenants
  async findCandidates({ deliveredAfter, deliveredBefore, limit }: { deliveredAfter: Date; deliveredBefore: Date; limit: number }): Promise<ReviewRequestCandidate[]> {
    const deliveredAt = sql<string>`max(${schema.shipments.updatedAt})`;
    const rows = await this.db.tx
      .select({ tenantId: schema.orders.tenantId, orderId: schema.orders.id, deliveredAt })
      .from(schema.orders)
      .innerJoin(schema.shipments, and(eq(schema.shipments.orderId, schema.orders.id), eq(schema.shipments.status, 'delivered')))
      .innerJoin(schema.stores, eq(schema.stores.id, schema.orders.storeId))
      .innerJoin(schema.tenants, eq(schema.tenants.id, schema.orders.tenantId))
      .where(
        and(
          eq(schema.orders.isTest, false),
          ne(schema.orders.status, 'cancelled'),
          eq(schema.tenants.status, 'active'),
          or(eq(schema.stores.notifyBuyersReviewEmail, true), eq(schema.stores.notifyBuyersReviewWhatsapp, true)),
          notExists(this.db.tx.select({ one: sql`1` }).from(schema.orderReviews).where(eq(schema.orderReviews.orderId, schema.orders.id))),
        ),
      )
      .groupBy(schema.orders.tenantId, schema.orders.id)
      .having(and(gte(deliveredAt, deliveredAfter.toISOString()), lte(deliveredAt, deliveredBefore.toISOString())))
      .orderBy(desc(deliveredAt))
      .limit(limit);
    return rows.map((row) => ({ tenantId: row.tenantId, orderId: row.orderId, deliveredAt: new Date(row.deliveredAt) }));
  }

  async find(orderId: string): Promise<ReviewRequestContext | null> {
    const [row] = await this.db.tx
      .select({
        storeId: schema.stores.id,
        storeName: schema.stores.name,
        storeSlug: schema.stores.slug,
        storeContactEmail: schema.stores.contactEmail,
        externalFrontendUrl: schema.stores.externalFrontendUrl,
        emailOn: schema.stores.notifyBuyersReviewEmail,
        whatsappOn: schema.stores.notifyBuyersReviewWhatsapp,
        buyerName: schema.customers.name,
        buyerEmail: schema.customers.email,
        buyerPhone: schema.customers.phone,
        erasedAt: schema.customers.erasedAt,
        isTest: schema.orders.isTest,
        status: schema.orders.status,
      })
      .from(schema.orders)
      .innerJoin(schema.customers, eq(schema.customers.id, schema.orders.customerId))
      .innerJoin(schema.stores, eq(schema.stores.id, schema.orders.storeId))
      .where(eq(schema.orders.id, orderId));
    if (!row) return null;

    const [review] = await this.db.tx.select({ id: schema.orderReviews.id }).from(schema.orderReviews).where(eq(schema.orderReviews.orderId, orderId));

    let storeBaseUrl: string | null = row.externalFrontendUrl;
    if (!storeBaseUrl) {
      const [domain] = await this.db.tx
        .select({ hostname: schema.storeDomains.hostname })
        .from(schema.storeDomains)
        .where(and(eq(schema.storeDomains.storeId, row.storeId), eq(schema.storeDomains.status, 'active')))
        .limit(1);
      storeBaseUrl = domain ? `https://${domain.hostname}` : this.platformDomain ? `https://${this.platformDomain}/${row.storeSlug}` : null;
    }

    const entries = await this.db.tx
      .select({ kind: schema.notificationLedger.kind, event: schema.notificationLedger.event, outcome: schema.notificationLedger.outcome, createdAt: schema.notificationLedger.createdAt })
      .from(schema.notificationLedger)
      .where(and(eq(schema.notificationLedger.subjectId, orderId), or(eq(schema.notificationLedger.kind, KINDS.email), eq(schema.notificationLedger.kind, KINDS.whatsapp))));
    const recorded: ReviewRequestContext['recorded'] = { email: {}, whatsapp: {} };
    for (const entry of entries) {
      if (entry.event !== 'review_request' && entry.event !== 'review_reminder') continue;
      const channel: ReviewChannel = entry.kind === KINDS.whatsapp ? 'whatsapp' : 'email';
      recorded[channel][entry.event] = { outcome: entry.outcome, at: entry.createdAt };
    }

    return {
      storeId: row.storeId,
      storeName: row.storeName,
      storeContactEmail: row.storeContactEmail,
      storeBaseUrl,
      reference: orderId.slice(0, 8).toUpperCase(),
      buyerName: row.buyerName,
      buyerEmail: row.buyerEmail,
      buyerPhone: row.buyerPhone,
      buyerErased: row.erasedAt !== null,
      isTest: row.isTest,
      orderStatus: row.status,
      reviewed: Boolean(review),
      emailOn: row.emailOn,
      whatsappOn: row.whatsappOn,
      recorded,
    };
  }
}
