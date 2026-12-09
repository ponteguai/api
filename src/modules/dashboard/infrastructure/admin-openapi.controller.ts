import { Controller, Get, Header, Inject, UseGuards } from '@nestjs/common';
import { NotFoundError } from '../../../shared/domain/errors';
import { adminOpenApiEnabled, ENV, type Env } from '../../../shared/infrastructure/config/env';
import { PublicRateLimitGuard } from '../../../shared/infrastructure/http/rate-limit';
import { buildAdminOpenApi } from './admin-openapi';

/**
 * The contract of the authenticated API. Off by default in production (ENABLE_ADMIN_OPENAPI=true turns it on): the
 * document lists every internal operation, which is useful to developers and of no use to visitors.
 */
@Controller('openapi.json')
export class AdminOpenApiController {
  private document: unknown;

  constructor(@Inject(ENV) private readonly env: Env) {}

  @Get()
  @UseGuards(PublicRateLimitGuard)
  @Header('Cache-Control', 'no-store')
  get() {
    if (!adminOpenApiEnabled(this.env)) throw new NotFoundError('Route');
    this.document ??= buildAdminOpenApi(this.env.PUBLIC_API_URL ?? null);
    return this.document;
  }
}
