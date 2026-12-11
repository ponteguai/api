import { Controller, Get, Header, Inject, Param, UseGuards } from '@nestjs/common';
import { PublicRateLimitGuard } from '../../../shared/infrastructure/http/rate-limit';
import { LookupPostalCode } from '../application/use-cases';

/** Visitors and buyers filling an address: no authentication, throttled per IP like the rest of the public API. */
@Controller('public/postal-codes')
export class PostalCodesController {
  constructor(@Inject(LookupPostalCode) private readonly lookup: LookupPostalCode) {}

  @Get(':postalCode')
  @UseGuards(PublicRateLimitGuard)
  @Header('Cache-Control', 'public, max-age=86400')
  find(@Param('postalCode') postalCode: string) {
    return this.lookup.execute(postalCode);
  }
}
