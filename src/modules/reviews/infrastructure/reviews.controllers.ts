import { Body, Controller, Get, Header, HttpCode, Inject, Param, Post, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { sendPage } from '../../../shared/infrastructure/http/paginated';
import { parseInput } from '../../../shared/infrastructure/http/parse-input';
import { CheckoutRateLimitGuard, PublicRateLimitGuard } from '../../../shared/infrastructure/http/rate-limit';
import { TenantId } from '../../identity/infrastructure/auth-context';
import { TenantAccessGuard } from '../../identity/infrastructure/auth.guards';
import { GetReviewForm, GetReviewSummary, ListOrderReviews, SubmitOrderReview } from '../application/use-cases';

export const reviewBody = z.object({ rating: z.number(), comment: z.string().nullable().optional() }).strict();

export const reviewListQuery = z.object({
  storeId: z.string().optional(),
  orderId: z.string().optional(),
  rating: z.coerce.number().int().optional(),
  limit: z.coerce.number().int().optional(),
  offset: z.coerce.number().int().optional(),
});
export const reviewSummaryQuery = z.object({ storeId: z.string().optional() });

/** Staff: what buyers said about their orders. */
@Controller('reviews')
@UseGuards(TenantAccessGuard)
export class ReviewsController {
  constructor(
    @Inject(ListOrderReviews) private readonly list: ListOrderReviews,
    @Inject(GetReviewSummary) private readonly summary: GetReviewSummary,
  ) {}

  @Get()
  async reviews(@TenantId() tenantId: string, @Query() query: unknown, @Res({ passthrough: true }) response: Response) {
    return sendPage(response, await this.list.execute(tenantId, parseInput(reviewListQuery, query)));
  }

  @Get('summary')
  stats(@TenantId() tenantId: string, @Query() query: unknown) {
    return this.summary.execute(tenantId, parseInput(reviewSummaryQuery, query));
  }
}

/** Buyers: no authentication; what they hold (a review link or the tracking link of their order) is the proof. */
@Controller('public')
export class PublicReviewsController {
  constructor(
    @Inject(GetReviewForm) private readonly form: GetReviewForm,
    @Inject(SubmitOrderReview) private readonly submit: SubmitOrderReview,
  ) {}

  @Get('reviews/:code')
  @UseGuards(PublicRateLimitGuard)
  @Header('Cache-Control', 'no-store')
  byCode(@Param('code') code: string) {
    return this.form.execute({ code });
  }

  @Post('reviews/:code')
  @HttpCode(200)
  @UseGuards(CheckoutRateLimitGuard)
  @Header('Cache-Control', 'no-store')
  rateByCode(@Param('code') code: string, @Body() body: unknown) {
    const { rating, comment } = parseInput(reviewBody, body);
    return this.submit.execute({ code }, { rating, comment });
  }

  @Get('orders/:token/review')
  @UseGuards(PublicRateLimitGuard)
  @Header('Cache-Control', 'no-store')
  byToken(@Param('token') token: string) {
    return this.form.execute({ token });
  }

  @Post('orders/:token/review')
  @HttpCode(200)
  @UseGuards(CheckoutRateLimitGuard)
  @Header('Cache-Control', 'no-store')
  rateByToken(@Param('token') token: string, @Body() body: unknown) {
    const { rating, comment } = parseInput(reviewBody, body);
    return this.submit.execute({ token }, { rating, comment });
  }
}
