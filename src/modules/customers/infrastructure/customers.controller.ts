import { Body, Controller, Get, HttpCode, Inject, Param, Patch, Post, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { sendPage } from '../../../shared/infrastructure/http/paginated';
import { parseInput } from '../../../shared/infrastructure/http/parse-input';
import { Permission, TenantId } from '../../identity/infrastructure/auth-context';
import { TenantAccessGuard } from '../../identity/infrastructure/auth.guards';
import { ExportCustomerData, EraseCustomerData } from '../application/privacy-use-cases';
import { CreateCustomer, GetCustomer, ListCustomers, UpdateCustomer } from '../application/use-cases';

export const createCustomerBody = z
  .object({
    name: z.string(),
    phone: z.string().optional(),
    email: z.string().optional(),
    kind: z.enum(['retail', 'wholesale']).optional(),
  })
  .strict();

export const updateCustomerBody = z
  .object({
    name: z.string().optional(),
    phone: z.string().nullable().optional(),
    email: z.string().nullable().optional(),
    kind: z.enum(['retail', 'wholesale']).optional(),
  })
  .strict();

export const eraseCustomerBody = z.object({ confirmName: z.string() }).strict();

export const listQuery = z.object({
  limit: z.coerce.number().int().optional(),
  offset: z.coerce.number().int().optional(),
  q: z.string().max(100).optional(),
});

@Controller('customers')
@UseGuards(TenantAccessGuard)
export class CustomersController {
  constructor(
    @Inject(CreateCustomer) private readonly createCustomer: CreateCustomer,
    @Inject(ListCustomers) private readonly listCustomers: ListCustomers,
    @Inject(GetCustomer) private readonly getCustomer: GetCustomer,
    @Inject(UpdateCustomer) private readonly updateCustomer: UpdateCustomer,
    @Inject(ExportCustomerData) private readonly exportData: ExportCustomerData,
    @Inject(EraseCustomerData) private readonly eraseData: EraseCustomerData,
  ) {}

  @Post()
  @Permission('customers:write')
  create(@TenantId() tenantId: string, @Body() body: unknown) {
    return this.createCustomer.execute(tenantId, parseInput(createCustomerBody, body));
  }

  @Get()
  async list(@TenantId() tenantId: string, @Query() query: unknown, @Res({ passthrough: true }) response: Response) {
    return sendPage(response, await this.listCustomers.execute(tenantId, parseInput(listQuery, query)));
  }

  @Get(':customerId')
  get(@TenantId() tenantId: string, @Param('customerId') customerId: string) {
    return this.getCustomer.execute(tenantId, customerId);
  }

  @Patch(':customerId')
  @Permission('customers:write')
  update(@TenantId() tenantId: string, @Param('customerId') customerId: string, @Body() body: unknown) {
    return this.updateCustomer.execute(tenantId, customerId, parseInput(updateCustomerBody, body));
  }

  /** LGPD: everything held about the customer, as a downloadable JSON file. */
  @Get(':customerId/export')
  @Permission('privacy:manage')
  async export(@TenantId() tenantId: string, @Param('customerId') customerId: string, @Res({ passthrough: true }) response: Response) {
    const data = await this.exportData.execute(tenantId, customerId);
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Content-Disposition', `attachment; filename="dados-cliente-${customerId.slice(0, 8)}.json"`);
    return data;
  }

  /** LGPD: erases the customer's personal data (irreversible). The orders stay, anonymized. */
  @Post(':customerId/erase')
  @HttpCode(200)
  @Permission('privacy:manage')
  erase(@TenantId() tenantId: string, @Param('customerId') customerId: string, @Body() body: unknown) {
    return this.eraseData.execute(tenantId, customerId, parseInput(eraseCustomerBody, body).confirmName);
  }
}
