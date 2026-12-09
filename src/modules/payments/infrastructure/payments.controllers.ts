import { Body, Controller, Get, HttpCode, Inject, Param, Post, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { UnauthenticatedError } from '../../../shared/domain/errors';
import { parseBasicAuth } from '../../../shared/infrastructure/http/basic-auth';
import { parseInput } from '../../../shared/infrastructure/http/parse-input';
import { Permission, TenantId } from '../../identity/infrastructure/auth-context';
import { TenantAccessGuard } from '../../identity/infrastructure/auth.guards';
import { CreatePaymentLink, HandlePagarmeWebhook, ListOrderPayments } from '../application/payment-use-cases';

export const paymentLinkBody = z
  .object({
    acceptedMethods: z.array(z.string()).optional(),
    maxInstallments: z.number().optional(),
  })
  .strict();

const webhookBody = z.object({ id: z.string().optional(), type: z.string(), data: z.unknown() });

@Controller('orders/:orderId/payments')
@UseGuards(TenantAccessGuard)
export class OrderPaymentsController {
  constructor(
    @Inject(CreatePaymentLink) private readonly createLink: CreatePaymentLink,
    @Inject(ListOrderPayments) private readonly listPayments: ListOrderPayments,
  ) {}

  @Get()
  list(@TenantId() tenantId: string, @Param('orderId') orderId: string) {
    return this.listPayments.execute(tenantId, orderId);
  }

  // Creates (or returns the still-valid) Pagar.me payment link of the order
  @Post('link')
  @Permission('orders:write')
  link(@TenantId() tenantId: string, @Param('orderId') orderId: string, @Body() body: unknown) {
    return this.createLink.execute(tenantId, orderId, parseInput(paymentLinkBody, body ?? {}));
  }
}

@Controller('webhooks/pagarme')
export class PagarmeWebhookController {
  constructor(@Inject(HandlePagarmeWebhook) private readonly handler: HandlePagarmeWebhook) {}

  @Post(':storeId')
  @HttpCode(200)
  async receive(@Param('storeId') storeId: string, @Req() request: Request, @Body() body: unknown) {
    const credentials = parseBasicAuth(request.header('authorization'));
    if (!credentials) throw new UnauthenticatedError('Invalid webhook credentials');

    const outcome = await this.handler.execute({
      storeId,
      username: credentials.username,
      password: credentials.password,
      event: parseInput(webhookBody, body),
    });
    // Always 2xx for authenticated events, so the provider does not retry what we deliberately ignored
    return { received: true, handled: outcome.handled };
  }
}
