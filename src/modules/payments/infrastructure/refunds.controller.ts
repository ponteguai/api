import { Body, Controller, Get, Headers, Inject, Param, Post, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import type { Actor } from '../../../shared/domain/access';
import { parseInput } from '../../../shared/infrastructure/http/parse-input';
import { CurrentActor, Permission } from '../../identity/infrastructure/auth-context';
import { TenantAccessGuard } from '../../identity/infrastructure/auth.guards';
import { ListOrderRefunds, RequestRefund } from '../application/refund-use-cases';
import type { Refund } from '../domain/refund';

export const refundBody = z
  .object({
    amountCents: z.number().optional(),
    reason: z.string(),
    note: z.string().nullable().optional(),
    /** The money was returned outside the gateway (boleto, bank transfer): only records it. */
    manual: z.boolean().optional(),
  })
  .strict();

/** What the API returns about a refund: no tenant id, no gateway internals beyond the references. */
export const toRefundView = (refund: Refund) => ({
  id: refund.id,
  orderId: refund.orderId,
  amountCents: refund.amountCents,
  reason: refund.reason,
  note: refund.note,
  status: refund.status,
  source: refund.source,
  chargeRef: refund.chargeRef,
  gatewayRef: refund.gatewayRef,
  failureCode: refund.failureCode,
  failureMessage: refund.failureMessage,
  requestedBy: refund.requestedBy,
  createdAt: refund.createdAt,
  updatedAt: refund.updatedAt,
});

@Controller('orders/:orderId/refunds')
@UseGuards(TenantAccessGuard)
export class OrderRefundsController {
  constructor(
    @Inject(RequestRefund) private readonly requestRefund: RequestRefund,
    @Inject(ListOrderRefunds) private readonly listRefunds: ListOrderRefunds,
  ) {}

  @Get()
  async list(@CurrentActor() actor: Actor, @Param('orderId') orderId: string) {
    return (await this.listRefunds.execute(actor.tenantId, orderId)).map(toRefundView);
  }

  // Returns (part of) a paid order to the buyer. `Idempotency-Key` is required: a retry with the same key never refunds twice.
  @Post()
  @Permission('orders:refund')
  async create(
    @CurrentActor() actor: Actor,
    @Param('orderId') orderId: string,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body() body: unknown,
    @Res({ passthrough: true }) response: Response,
  ) {
    const result = await this.requestRefund.execute(actor.tenantId, { userId: actor.userId }, orderId, idempotencyKey, parseInput(refundBody, body ?? {}));
    if (result.replayed) response.setHeader('Idempotent-Replayed', 'true');
    return toRefundView(result.refund);
  }
}
