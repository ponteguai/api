import {
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Query,
  Body,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { NotFoundError } from '../../../shared/domain/errors';
import { parseInput } from '../../../shared/infrastructure/http/parse-input';
import { PublicRateLimitGuard } from '../../../shared/infrastructure/http/rate-limit';
import { Permission, TenantId } from '../../identity/infrastructure/auth-context';
import { TenantAccessGuard } from '../../identity/infrastructure/auth.guards';
import { AddStoreDomain, ListStoreDomains, RemoveStoreDomain, ResolveStorefront, VerifyStoreDomain } from '../application/use-cases';

export const addDomainBody = z.object({ hostname: z.string() }).strict();
const resolveQuery = z.object({ host: z.string().max(300).optional(), slug: z.string().max(100).optional() });

/** Advisory for CDNs (the storefront also keeps its own data cache): a found store may be served stale briefly, a miss is re-asked soon. */
export const RESOLVE_FOUND_CACHE = 'public, max-age=0, s-maxage=30, stale-while-revalidate=30';
export const RESOLVE_MISSING_CACHE = 'max-age=0, s-maxage=10';

@Controller('stores/:storeId/domains')
@UseGuards(TenantAccessGuard)
export class StoreDomainsController {
  constructor(
    @Inject(AddStoreDomain) private readonly addDomain: AddStoreDomain,
    @Inject(ListStoreDomains) private readonly listDomains: ListStoreDomains,
    @Inject(VerifyStoreDomain) private readonly verifyDomain: VerifyStoreDomain,
    @Inject(RemoveStoreDomain) private readonly removeDomain: RemoveStoreDomain,
  ) {}

  @Get()
  list(@TenantId() tenantId: string, @Param('storeId') storeId: string) {
    return this.listDomains.execute(tenantId, storeId);
  }

  @Post()
  @Permission('stores:manage')
  add(@TenantId() tenantId: string, @Param('storeId') storeId: string, @Body() body: unknown) {
    return this.addDomain.execute(tenantId, storeId, parseInput(addDomainBody, body).hostname);
  }

  // Re-checks DNS / certificate status with the provider
  @Post(':domainId/verify')
  @HttpCode(200)
  @Permission('stores:manage')
  verify(@TenantId() tenantId: string, @Param('storeId') storeId: string, @Param('domainId') domainId: string) {
    return this.verifyDomain.execute(tenantId, storeId, domainId);
  }

  @Delete(':domainId')
  @HttpCode(204)
  @Permission('stores:manage')
  async remove(@TenantId() tenantId: string, @Param('storeId') storeId: string, @Param('domainId') domainId: string) {
    await this.removeDomain.execute(tenantId, storeId, domainId);
  }
}

@Controller('public')
@UseGuards(PublicRateLimitGuard)
export class PublicStorefrontController {
  constructor(@Inject(ResolveStorefront) private readonly resolveStorefront: ResolveStorefront) {}

  // Called by the storefront server with the visitor's host and, for <platform>/<slug>, the first path segment.
  // The answer depends only on the `host` and `slug` query parameters (part of any cache key), never on headers.
  @Get('resolve')
  async resolve(@Query() query: unknown, @Res({ passthrough: true }) response: Response) {
    const { host, slug } = parseInput(resolveQuery, query);
    const storefront = await this.resolveStorefront.execute({ host, slug });
    response.setHeader('Cache-Control', storefront ? RESOLVE_FOUND_CACHE : RESOLVE_MISSING_CACHE);
    if (!storefront) throw new NotFoundError('Store');
    return storefront;
  }
}
