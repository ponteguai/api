import { Controller, HttpCode, Inject, Param, Post, Req, UseGuards, type RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import { NotFoundError, ValidationError } from '../../../shared/domain/errors';
import { ENV, type Env } from '../../../shared/infrastructure/config/env';
import { WebhookRateLimitGuard } from '../../../shared/infrastructure/http/rate-limit';
import { CARRIER_REGISTRY, type CarrierRegistry } from '../application/carrier-gateway';
import { RecordCarrierEvents } from '../application/shipment-events';

/**
 * Tracking webhooks of carriers that implement `parseWebhook`. Unversioned like the other webhooks, so the URL registered at
 * the carrier never changes. Anything the gateway cannot verify is a 401; carriers without a webhook (or unknown ones) are a 404.
 */
@Controller('webhooks/carriers')
export class CarrierWebhookController {
  constructor(
    @Inject(CARRIER_REGISTRY) private readonly registry: CarrierRegistry,
    @Inject(RecordCarrierEvents) private readonly record: RecordCarrierEvents,
    @Inject(ENV) private readonly env: Env,
  ) {}

  @Post(':carrier')
  @HttpCode(200)
  @UseGuards(WebhookRateLimitGuard)
  async receive(@Param('carrier') carrier: string, @Req() request: RawBodyRequest<Request>) {
    const gateway = this.registry.get(carrier);
    if (!gateway?.parseWebhook) throw new NotFoundError('Carrier webhook');
    if (!request.rawBody) throw new ValidationError('empty body');
    const updates = gateway.parseWebhook(request.headers, request.rawBody, this.env.CARRIER_WEBHOOK_SECRETS[carrier] ?? {});
    const result = await this.record.execute(carrier, 'webhook', updates);
    return { received: updates.length, ...result };
  }
}
