import { Body, Controller, Get, Inject, Param, Patch, Post, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { sendPage } from '../../../shared/infrastructure/http/paginated';
import { parseInput } from '../../../shared/infrastructure/http/parse-input';
import { Permission, TenantId } from '../../identity/infrastructure/auth-context';
import { TenantAccessGuard } from '../../identity/infrastructure/auth.guards';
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
}
