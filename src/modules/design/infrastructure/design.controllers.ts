import { Body, Controller, Get, Header, HttpCode, Inject, Param, Post, Put, Query, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { parseInput } from '../../../shared/infrastructure/http/parse-input';
import { PublicRateLimitGuard } from '../../../shared/infrastructure/http/rate-limit';
import { Permission, TenantId } from '../../identity/infrastructure/auth-context';
import { TenantAccessGuard } from '../../identity/infrastructure/auth.guards';
import { CreateThemePreview, GetStoreTheme, GetThemePreview, SaveStoreTheme, SuggestStoreDesign } from '../application/use-cases';

export const themeBody = z.object({ theme: z.unknown() }).strict();
export const suggestBody = z
  .object({
    prompt: z.string().optional(),
    images: z.array(z.string()).optional(),
    referenceUrl: z.string().optional(),
    count: z.number().optional(),
  })
  .strict();
const previewQuery = z.object({ token: z.string().max(12_000) });

/** The owner's side: read, save and preview a store design, and ask the AI for suggestions. */
@Controller('stores/:storeId/theme')
@UseGuards(TenantAccessGuard)
export class StoreThemeController {
  constructor(
    @Inject(GetStoreTheme) private readonly get: GetStoreTheme,
    @Inject(SaveStoreTheme) private readonly save: SaveStoreTheme,
    @Inject(CreateThemePreview) private readonly preview: CreateThemePreview,
    @Inject(SuggestStoreDesign) private readonly suggest: SuggestStoreDesign,
  ) {}

  @Get()
  read(@TenantId() tenantId: string, @Param('storeId') storeId: string) {
    return this.get.execute(tenantId, storeId);
  }

  // `{ "theme": null }` removes the custom design
  @Put()
  @Permission('stores:manage')
  write(@TenantId() tenantId: string, @Param('storeId') storeId: string, @Body() body: unknown) {
    return this.save.execute(tenantId, storeId, parseInput(themeBody, body).theme ?? null);
  }

  // A signed, short-lived link to see an unsaved theme on the real storefront (`?preview=<token>`)
  @Post('preview')
  @HttpCode(200)
  @Permission('stores:manage')
  createPreview(@TenantId() tenantId: string, @Param('storeId') storeId: string, @Body() body: unknown) {
    return this.preview.execute(tenantId, storeId, parseInput(themeBody, body).theme);
  }

  @Post('suggest')
  @HttpCode(200)
  @Permission('stores:manage')
  @Header('Cache-Control', 'no-store')
  suggestDesigns(@TenantId() tenantId: string, @Param('storeId') storeId: string, @Body() body: unknown) {
    return this.suggest.execute(tenantId, storeId, parseInput(suggestBody, body ?? {}));
  }
}

/** Public: lets the storefront resolve a preview token (only the API can verify its signature). */
@Controller('public/stores/:slug')
export class PublicThemePreviewController {
  constructor(@Inject(GetThemePreview) private readonly preview: GetThemePreview) {}

  @Get('theme-preview')
  @UseGuards(PublicRateLimitGuard)
  @Header('Cache-Control', 'no-store')
  read(@Param('slug') slug: string, @Query() query: unknown) {
    return this.preview.execute(slug, parseInput(previewQuery, query).token);
  }
}
