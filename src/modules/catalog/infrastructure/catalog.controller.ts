import { Body, Controller, Get, Inject, Param, Patch, Post, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { sendPage } from '../../../shared/infrastructure/http/paginated';
import { parseInput } from '../../../shared/infrastructure/http/parse-input';
import { Permission, TenantId } from '../../identity/infrastructure/auth-context';
import { TenantAccessGuard } from '../../identity/infrastructure/auth.guards';
import { CreateProduct, GetCatalogFacets, GetProduct, ListProducts, UpdateProduct } from '../application/use-cases';

const brand = z.string().max(200);
const tags = z.array(z.string().max(200)).max(100);

export const createProductBody = z
  .object({
    sku: z.string().nullable().optional().describe('Optional: when missing or blank a SKU is generated from the name (e.g. DIOR-SAUVAGE-EAU-7K3F)'),
    name: z.string(),
    description: z.string().optional(),
    brand: brand.nullable().optional(),
    tags: tags.optional(),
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
    brand: brand.nullable().optional(),
    tags: tags.nullable().optional(),
    retailPriceCents: z.number().optional(),
    wholesalePriceCents: z.number().nullable().optional(),
    imageUrls: z.array(z.string()).optional(),
    active: z.boolean().optional(),
  })
  .strict();

/** `?tag=a&tag=b` (every tag must match) or a single `?tag=a`. */
export const tagQuery = z.union([z.string().max(100), z.array(z.string().max(100)).max(10)]);

export const listQuery = z.object({
  limit: z.coerce.number().int().optional(),
  offset: z.coerce.number().int().optional(),
  q: z.string().max(100).optional(),
  active: z.enum(['true', 'false']).optional(),
  brand: z.string().max(100).optional(),
  tag: tagQuery.optional(),
});

@Controller('products')
@UseGuards(TenantAccessGuard)
export class CatalogController {
  constructor(
    @Inject(CreateProduct) private readonly createProduct: CreateProduct,
    @Inject(ListProducts) private readonly listProducts: ListProducts,
    @Inject(GetProduct) private readonly getProduct: GetProduct,
    @Inject(UpdateProduct) private readonly updateProduct: UpdateProduct,
    @Inject(GetCatalogFacets) private readonly getFacets: GetCatalogFacets,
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

  // Declared before ':productId' so "facets" is not read as a product id
  @Get('facets')
  facets(@TenantId() tenantId: string) {
    return this.getFacets.execute(tenantId);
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
