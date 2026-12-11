import { Body, Controller, Delete, Get, Header, Headers, HttpCode, Inject, Param, Post, Put, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { ENV, type Env } from '../../../shared/infrastructure/config/env';
import { sendPage } from '../../../shared/infrastructure/http/paginated';
import { parseInput } from '../../../shared/infrastructure/http/parse-input';
import { CheckoutRateLimitGuard, PublicRateLimitGuard } from '../../../shared/infrastructure/http/rate-limit';
import { Permission, TenantId } from '../../identity/infrastructure/auth-context';
import { TenantAccessGuard } from '../../identity/infrastructure/auth.guards';
import {
  CreateOrderShareLink,
  CreatePublicPaymentLink,
  GetPublicFacets,
  GetPublicOrder,
  GetPublicProduct,
  GetPublicStore,
  ListPublicProducts,
  ListStoreProducts,
  PublishStoreProduct,
  QuoteCart,
  StorefrontCheckout,
  UnpublishStoreProduct,
} from '../application/use-cases';
import { buildPublicOpenApi } from './public-openapi';

export const publishBody = z
  .object({ visible: z.boolean().optional(), priceCents: z.number().nullable().optional(), position: z.number().optional() })
  .strict();

const cartItems = z.array(z.object({ productId: z.string(), quantity: z.number() }).strict());
const quoteBody = z.object({ items: cartItems }).strict();
const checkoutBody = z
  .object({
    items: cartItems,
    customer: z.object({ name: z.string(), email: z.string().optional(), phone: z.string().optional() }).strict(),
    notes: z.string().max(1000).optional(),
    shippingAddress: z
      .object({
        recipientName: z.string(),
        postalCode: z.string(),
        street: z.string(),
        number: z.string(),
        complement: z.string().nullable().optional(),
        neighborhood: z.string(),
        city: z.string(),
        state: z.string(),
      })
      .strict()
      .optional(),
  })
  .strict();
const paymentLinkBody = z.object({ acceptedMethods: z.array(z.string()).optional(), maxInstallments: z.number().optional() }).strict();
const productsQuery = z.object({
  limit: z.coerce.number().int().optional(),
  offset: z.coerce.number().int().optional(),
  q: z.string().max(100).optional(),
  brand: z.string().max(100).optional(),
  tag: z.union([z.string().max(100), z.array(z.string().max(100)).max(10)]).optional(),
});

/** Staff: what each store publishes, and sharing an order with its customer. */
@Controller()
@UseGuards(TenantAccessGuard)
export class StoreCatalogController {
  constructor(
    @Inject(ListStoreProducts) private readonly list: ListStoreProducts,
    @Inject(PublishStoreProduct) private readonly publish: PublishStoreProduct,
    @Inject(UnpublishStoreProduct) private readonly unpublish: UnpublishStoreProduct,
    @Inject(CreateOrderShareLink) private readonly shareLink: CreateOrderShareLink,
  ) {}

  @Get('stores/:storeId/products')
  products(@TenantId() tenantId: string, @Param('storeId') storeId: string) {
    return this.list.execute(tenantId, storeId);
  }

  @Put('stores/:storeId/products/:productId')
  @HttpCode(204)
  @Permission('catalog:write')
  async publishProduct(
    @TenantId() tenantId: string,
    @Param('storeId') storeId: string,
    @Param('productId') productId: string,
    @Body() body: unknown,
  ) {
    await this.publish.execute(tenantId, storeId, productId, parseInput(publishBody, body ?? {}));
  }

  @Delete('stores/:storeId/products/:productId')
  @HttpCode(204)
  @Permission('catalog:write')
  async unpublishProduct(@TenantId() tenantId: string, @Param('storeId') storeId: string, @Param('productId') productId: string) {
    await this.unpublish.execute(tenantId, storeId, productId);
  }

  // The token is returned once; build the customer link from it (e.g. https://store/orders/<token>)
  @Post('orders/:orderId/share-link')
  @Header('Cache-Control', 'no-store')
  @Permission('orders:write')
  share(@TenantId() tenantId: string, @Param('orderId') orderId: string) {
    return this.shareLink.execute(tenantId, orderId);
  }
}

/** Visitors and buyers: no authentication, throttled per IP. */
@Controller('public')
export class PublicStorefrontApiController {
  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(GetPublicStore) private readonly getStore: GetPublicStore,
    @Inject(ListPublicProducts) private readonly listProducts: ListPublicProducts,
    @Inject(GetPublicProduct) private readonly getProduct: GetPublicProduct,
    @Inject(GetPublicFacets) private readonly getFacets: GetPublicFacets,
    @Inject(QuoteCart) private readonly quote: QuoteCart,
    @Inject(StorefrontCheckout) private readonly checkout: StorefrontCheckout,
    @Inject(GetPublicOrder) private readonly getOrder: GetPublicOrder,
    @Inject(CreatePublicPaymentLink) private readonly paymentLink: CreatePublicPaymentLink,
  ) {}

  // The contract for store frontends (and the AI tools that generate them)
  @Get('openapi.json')
  @UseGuards(PublicRateLimitGuard)
  @Header('Cache-Control', 'public, max-age=300')
  openApi() {
    return buildPublicOpenApi(this.env.PUBLIC_API_URL ?? null);
  }

  @Get('stores/:slug')
  @UseGuards(PublicRateLimitGuard)
  @Header('Cache-Control', 'public, max-age=60')
  store(@Param('slug') slug: string) {
    return this.getStore.execute(slug);
  }

  @Get('stores/:slug/products')
  @UseGuards(PublicRateLimitGuard)
  @Header('Cache-Control', 'public, max-age=30')
  async products(@Param('slug') slug: string, @Query() query: unknown, @Res({ passthrough: true }) response: Response) {
    const { limit, offset, q, brand, tag } = parseInput(productsQuery, query);
    return sendPage(response, await this.listProducts.execute(slug, { limit, offset, search: q, brand, tag }));
  }

  @Get('stores/:slug/facets')
  @UseGuards(PublicRateLimitGuard)
  @Header('Cache-Control', 'public, max-age=60')
  facets(@Param('slug') slug: string) {
    return this.getFacets.execute(slug);
  }

  @Get('stores/:slug/products/:productId')
  @UseGuards(PublicRateLimitGuard)
  @Header('Cache-Control', 'public, max-age=30')
  product(@Param('slug') slug: string, @Param('productId') productId: string) {
    return this.getProduct.execute(slug, productId);
  }

  @Post('stores/:slug/quote')
  @HttpCode(200)
  @UseGuards(PublicRateLimitGuard)
  cartQuote(@Param('slug') slug: string, @Body() body: unknown) {
    return this.quote.execute(slug, parseInput(quoteBody, body).items);
  }

  @Post('stores/:slug/checkout')
  @UseGuards(CheckoutRateLimitGuard)
  @Header('Cache-Control', 'no-store')
  place(@Param('slug') slug: string, @Headers('idempotency-key') idempotencyKey: string | undefined, @Body() body: unknown) {
    const { items, customer, notes, shippingAddress } = parseInput(checkoutBody, body);
    return this.checkout.execute(slug, { items, customer, notes, shippingAddress, idempotencyKey });
  }

  @Get('orders/:token')
  @UseGuards(PublicRateLimitGuard)
  @Header('Cache-Control', 'no-store')
  order(@Param('token') token: string) {
    return this.getOrder.execute(token);
  }

  @Post('orders/:token/payment-link')
  @HttpCode(200)
  @UseGuards(CheckoutRateLimitGuard)
  @Header('Cache-Control', 'no-store')
  link(@Param('token') token: string, @Body() body: unknown) {
    return this.paymentLink.execute(token, parseInput(paymentLinkBody, body ?? {}));
  }
}
