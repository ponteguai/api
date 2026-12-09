import { randomUUID } from 'node:crypto';
import type { TenantTransactionRunner } from '../../../shared/application/tenant-transaction-runner.port';
import { NotFoundError } from '../../../shared/domain/errors';
import type { Page } from '../../../shared/domain/pagination';
import { assertUuid } from '../../../shared/domain/validation';
import { applyCustomerUpdate, newCustomer, type Customer, type CustomerUpdateInput } from '../domain/customer';
import { NO_AUDIT, type AuditLogger } from '../../audit/application/audit';
import { AUDIT_ACTIONS, fieldChanges } from '../../audit/domain/audit';
import type { CustomerRepository } from './ports';

export class CreateCustomer {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly customers: CustomerRepository,
    private readonly newId: () => string = randomUUID,
    private readonly now: () => Date = () => new Date(),
    private readonly audit: AuditLogger = NO_AUDIT,
  ) {}

  async execute(
    tenantId: string,
    input: { name: unknown; phone?: unknown; email?: unknown; kind?: unknown },
  ): Promise<Customer> {
    const customer = newCustomer({ ...input, id: this.newId(), tenantId }, this.now());
    return this.runner.run(tenantId, async () => {
      await this.customers.insert(customer);
      await this.audit.record({
        tenantId,
        action: AUDIT_ACTIONS.customerCreated,
        entityType: 'customer',
        entityId: customer.id,
        summary: 'Customer created',
        changes: { kind: { after: customer.kind } },
      });
      return customer;
    });
  }
}

export class ListCustomers {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly customers: CustomerRepository,
  ) {}

  execute(tenantId: string, page: { limit?: number; offset?: number; q?: string } = {}): Promise<Page<Customer>> {
    const limit = Math.min(Math.max(page.limit ?? 50, 1), 100);
    const offset = Math.max(page.offset ?? 0, 0);
    const search = page.q?.trim().slice(0, 100) || undefined;
    return this.runner.run(tenantId, async () => ({
      items: await this.customers.list({ limit, offset, search }),
      total: await this.customers.count({ search }),
    }));
  }
}

export class GetCustomer {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly customers: CustomerRepository,
  ) {}

  async execute(tenantId: string, customerId: string): Promise<Customer> {
    assertUuid(customerId, 'customerId');
    const customer = await this.runner.run(tenantId, () => this.customers.findById(customerId));
    if (!customer) throw new NotFoundError('Customer', customerId);
    return customer;
  }
}

export class UpdateCustomer {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly customers: CustomerRepository,
    private readonly audit: AuditLogger = NO_AUDIT,
  ) {}

  async execute(tenantId: string, customerId: string, input: CustomerUpdateInput): Promise<Customer> {
    assertUuid(customerId, 'customerId');
    return this.runner.run(tenantId, async () => {
      const customer = await this.customers.findById(customerId);
      if (!customer) throw new NotFoundError('Customer', customerId);
      const updated = applyCustomerUpdate(customer, input);
      await this.customers.update(updated);
      await this.audit.record({
        tenantId,
        action: AUDIT_ACTIONS.customerUpdated,
        entityType: 'customer',
        entityId: customer.id,
        summary: 'Customer updated',
        // Names, phone and e-mail are personal data: only the names of the fields that changed are listed (`redactedFields`)
        changes: fieldChanges(customer, updated, ['kind', 'name', 'phone', 'email']),
      });
      return updated;
    });
  }
}
