import { BadRequestException, Body, Controller, Get, HttpCode, Inject, NotFoundException, Post, Query, Req, UseGuards, type RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { parseInput } from '../../../shared/infrastructure/http/parse-input';
import { AllowSuspendedTenant, CurrentUser, Permission, TenantId } from '../../identity/infrastructure/auth-context';
import { TenantAccessGuard } from '../../identity/infrastructure/auth.guards';
import type { User } from '../../identity/domain/identity';
import { GetBillingOverview, HandleStripeWebhook, ListFeePeriods, OpenBillingPortal, StartCheckout } from '../application/billing-use-cases';

export const checkoutBody = z.object({ planKey: z.string().min(1).max(60) }).strict();
export const feesQuery = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50) });

@Controller('billing')
@UseGuards(TenantAccessGuard)
export class BillingController {
  constructor(
    @Inject(GetBillingOverview) private readonly overview: GetBillingOverview,
    @Inject(StartCheckout) private readonly checkout: StartCheckout,
    @Inject(OpenBillingPortal) private readonly portal: OpenBillingPortal,
    @Inject(ListFeePeriods) private readonly fees: ListFeePeriods,
  ) {}

  @Get()
  @Permission('billing:manage')
  @AllowSuspendedTenant()
  get(@TenantId() tenantId: string) {
    return this.overview.execute(tenantId);
  }

  // Revenue-fee history: one entry per renewal, with the revenue it was computed from
  @Get('fees')
  @Permission('billing:manage')
  listFees(@TenantId() tenantId: string, @Query() query: unknown) {
    return this.fees.execute(tenantId, parseInput(feesQuery, query).limit);
  }

  @Post('checkout')
  @HttpCode(200)
  @Permission('billing:manage')
  startCheckout(@TenantId() tenantId: string, @CurrentUser() user: User, @Body() body: unknown) {
    const { planKey } = parseInput(checkoutBody, body);
    return this.checkout.execute(tenantId, { planKey, billingEmail: user.email });
  }

  @Post('portal')
  @HttpCode(200)
  @Permission('billing:manage')
  openPortal(@TenantId() tenantId: string) {
    return this.portal.execute(tenantId);
  }
}

export const STRIPE_WEBHOOK_HANDLER = Symbol('StripeWebhookHandler');

@Controller('webhooks/stripe')
export class StripeWebhookController {
  constructor(@Inject(STRIPE_WEBHOOK_HANDLER) private readonly handler: HandleStripeWebhook | null) {}

  @Post()
  @HttpCode(200)
  async receive(@Req() request: RawBodyRequest<Request>) {
    if (!this.handler) throw new NotFoundException();
    if (!request.rawBody) throw new BadRequestException('Missing request body');
    const outcome = await this.handler.execute(request.rawBody, request.header('stripe-signature'));
    // 2xx for every authenticated event, so Stripe does not retry what was deliberately ignored
    return { received: true, handled: outcome.handled };
  }
}
