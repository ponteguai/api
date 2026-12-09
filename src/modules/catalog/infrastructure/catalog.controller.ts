import { Body, Controller, Get, Inject, Param, Patch, Post, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { sendPage } from '../../../shared/infrastructure/http/paginated';
import { parseInput } from '../../../shared/infrastructure/http/parse-input';
import { Permission, TenantId } from '../../identity/infrastructure/auth-context';
import { TenantAccessGuard } from '../../identity/infrastructure/auth.guards';
import { CreateProduct, GetProduct, ListProducts, UpdateProduct } from '../application/use-cases';

export const createProductBody = z
  .object({
    sku: z.string(),
    name: z.string(),
    description: z.string().optional(),
    retailPriceCents: z.number(),
    wholesalePriceCents: z.number().nullable().optional(),
    imageUrls: z.array(z.string()).optional(),
  })
  .strict();

export const updateProductBody = z
  .object({
    sku: z.string().optional(),
    name: z.string().optional(),
    description: z.string().nullable().optional(),
    retailPriceCents: z.number().optional(),
    wholesalePriceCents: z.number().nullable().optional(),
    imageUrls: z.array(z.string()).optional(),
    active: z.boolean().optional(),
  })
  .strict();

export const listQuery = z.object({
  limit: z.coerce.number().int().optional(),
  offset: z.coerce.number().int().optional(),
  q: z.string().max(100).optional(),
  active: z.enum(['true', 'false']).optional(),
});

@Controller('products')
@UseGuards(TenantAccessGuard)
export class CatalogController {
  constructor(
    @Inject(CreateProduct) private readonly createProduct: CreateProduct,
    @Inject(ListProducts) private readonly listProducts: ListProducts,
    @Inject(GetProduct) private readonly getProduct: GetProduct,
    @Inject(UpdateProduct) private readonly updateProduct: UpdateProduct,
  ) {}

  @Post()
  @Permission('catalog:write')
  create(@TenantId() tenantId: string, @Body() body: unknown) {
    return this.createProduct.execute(tenantId, parseInput(createProductBody, body));
  }

  @Get()
  async list(@TenantId() tenantId: string, @Query() query: unknown, @Res({ passthrough: true }) response: Response) {
    const { active, ...page } = parseInput(listQuery, query);
    return sendPage(response, await this.listProducts.execute(tenantId, { ...page, active: active === undefined ? undefined : active === 'true' }));
  }

  @Get(':productId')
  get(@TenantId() tenantId: string, @Param('productId') productId: string) {
    return this.getProduct.execute(tenantId, productId);
  }

  @Patch(':productId')
  @Permission('catalog:write')
  update(@TenantId() tenantId: string, @Param('productId') productId: string, @Body() body: unknown) {
    return this.updateProduct.execute(tenantId, productId, parseInput(updateProductBody, body));
  }
}
