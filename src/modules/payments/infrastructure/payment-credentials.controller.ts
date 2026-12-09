import { Body, Controller, Get, Header, Inject, Param, Put, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { parseInput } from '../../../shared/infrastructure/http/parse-input';
import { Permission, TenantId } from '../../identity/infrastructure/auth-context';
import { TenantAccessGuard } from '../../identity/infrastructure/auth.guards';
import { GetGatewayCredentialStatus, SaveGatewayCredentials } from '../application/use-cases';

export const saveBody = z.object({ secretKey: z.string(), publicKey: z.string().optional() }).strict();

@Controller('stores/:storeId/payment-credentials')
@UseGuards(TenantAccessGuard)
@Permission('payments:manage')
export class PaymentCredentialsController {
  constructor(
    @Inject(SaveGatewayCredentials) private readonly save: SaveGatewayCredentials,
    @Inject(GetGatewayCredentialStatus) private readonly status: GetGatewayCredentialStatus,
  ) {}

  // The response contains the webhook password, which is shown only once
  @Put(':provider')
  @Header('Cache-Control', 'no-store')
  put(
    @TenantId() tenantId: string,
    @Param('storeId') storeId: string,
    @Param('provider') provider: string,
    @Body() body: unknown,
  ) {
    return this.save.execute(tenantId, storeId, provider, parseInput(saveBody, body));
  }

  @Get(':provider')
  get(@TenantId() tenantId: string, @Param('storeId') storeId: string, @Param('provider') provider: string) {
    return this.status.execute(tenantId, storeId, provider);
  }
}
