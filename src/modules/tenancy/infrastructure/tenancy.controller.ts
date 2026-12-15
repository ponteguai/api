import { Body, Controller, Get, Inject, Param, Patch, Post, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { parseInput } from '../../../shared/infrastructure/http/parse-input';
import { Permission, TenantId } from '../../identity/infrastructure/auth-context';
import { TenantAccessGuard } from '../../identity/infrastructure/auth.guards';
import { CreateStore, GetStore, ListStores, UpdateStore } from '../application/use-cases';
import { MAX_BANNERS } from '../domain/store-banners';

// The domain validates every value (URLs, lengths, schedule); this only fixes the shape
const bannerBody = z
  .object({
    id: z.string().nullable().optional(),
    imageUrl: z.string(),
    mobileImageUrl: z.string().nullable().optional(),
    alt: z.string(),
    title: z.string().nullable().optional(),
    text: z.string().nullable().optional(),
    ctaLabel: z.string().nullable().optional(),
    link: z.string().nullable().optional(),
    tone: z.string().optional(),
    position: z.string().optional(),
    active: z.boolean().optional(),
    startsAt: z.string().nullable().optional(),
    endsAt: z.string().nullable().optional(),
  })
  .strict();

const settingsFields = {
  description: z.string().nullable().optional(),
  logoUrl: z.string().nullable().optional(),
  banners: z.array(bannerBody).max(MAX_BANNERS).optional(),
  primaryColor: z.string().nullable().optional(),
  contactEmail: z.string().nullable().optional(),
  contactPhone: z.string().nullable().optional(),
  externalFrontendUrl: z.string().nullable().optional(),
  allowedOrigins: z.array(z.string()).optional(),
  notifyBuyersOnShipment: z.boolean().optional(),
  notifyBuyersOnRefund: z.boolean().optional(),
  notifyBuyersWhatsappOnOrder: z.boolean().optional(),
  notifyBuyersWhatsappOnShipment: z.boolean().optional(),
  notifyBuyersWhatsappOnRefund: z.boolean().optional(),
  notifyBuyersWhatsappOnUnpaid: z.boolean().optional(),
  notifyBuyersReviewEmail: z.boolean().optional(),
  notifyBuyersReviewWhatsapp: z.boolean().optional(),
  handoffAlertPhone: z.string().nullable().optional(),
};
export const createStoreBody = z.object({ name: z.string(), slug: z.string() }).strict();
export const updateStoreBody = z
  .object({ name: z.string().optional(), slug: z.string().optional(), status: z.enum(['active', 'suspended']).optional(), ...settingsFields })
  .strict();

@Controller('stores')
@UseGuards(TenantAccessGuard)
export class TenancyController {
  constructor(
    @Inject(CreateStore) private readonly createStore: CreateStore,
    @Inject(UpdateStore) private readonly updateStore: UpdateStore,
    @Inject(ListStores) private readonly listStores: ListStores,
    @Inject(GetStore) private readonly getStore: GetStore,
  ) {}

  @Get(':storeId')
  get(@TenantId() tenantId: string, @Param('storeId') storeId: string) {
    return this.getStore.execute(tenantId, storeId);
  }

  @Post()
  @Permission('stores:manage')
  store(@TenantId() tenantId: string, @Body() body: unknown) {
    return this.createStore.execute(tenantId, parseInput(createStoreBody, body));
  }

  @Patch(':storeId')
  @Permission('stores:manage')
  update(@TenantId() tenantId: string, @Param('storeId') storeId: string, @Body() body: unknown) {
    return this.updateStore.execute(tenantId, storeId, parseInput(updateStoreBody, body));
  }

  @Get()
  stores(@TenantId() tenantId: string) {
    return this.listStores.execute(tenantId);
  }
}
