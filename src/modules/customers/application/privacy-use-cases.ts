import type { TenantTransactionRunner } from '../../../shared/application/tenant-transaction-runner.port';
import { BusinessRuleError, NotFoundError, ValidationError } from '../../../shared/domain/errors';
import { assertUuid } from '../../../shared/domain/validation';
import { NO_AUDIT, type AuditLogger } from '../../audit/application/audit';
import { AUDIT_ACTIONS } from '../../audit/domain/audit';
import { eraseCustomer } from '../domain/customer';
import type { CustomerRepository } from './ports';
import type { CustomerDataExport, CustomerErasureReport, CustomerPrivacyRepository } from './privacy-ports';

/** Everything the platform holds about a customer, for the company to hand to the data subject. Audited (without the data). */
export class ExportCustomerData {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly customers: CustomerRepository,
    private readonly privacy: CustomerPrivacyRepository,
    private readonly audit: AuditLogger = NO_AUDIT,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async execute(tenantId: string, customerId: string): Promise<CustomerDataExport> {
    assertUuid(customerId, 'customerId');
    return this.runner.run(tenantId, async () => {
      const customer = await this.customers.findById(customerId);
      if (!customer) throw new NotFoundError('Customer', customerId);
      if (customer.erasedAt) throw new BusinessRuleError('the personal data of this customer was erased: there is nothing to export');
      const data = await this.privacy.collect(customerId, this.now());
      if (!data) throw new NotFoundError('Customer', customerId);
      await this.audit.record({
        tenantId,
        action: AUDIT_ACTIONS.customerExported,
        entityType: 'customer',
        entityId: customerId,
        summary: 'Personal data of a customer exported',
        changes: { orders: { after: data.orders.length }, conversations: { after: data.conversations.length } },
      });
      return data;
    });
  }
}

export interface ErasedCustomer {
  customerId: string;
  erasedAt: Date;
  erased: CustomerErasureReport;
}

/**
 * Erases the personal data of a customer (LGPD art. 18, VI). Orders and payments stay for the company's fiscal and legal
 * obligations, anonymized: no name, phone, e-mail, address, notes, tracking link or conversation remains. Refused while the
 * customer has orders in progress (they still need the contact data). Irreversible, so the caller must repeat the name.
 */
export class EraseCustomerData {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly customers: CustomerRepository,
    private readonly privacy: CustomerPrivacyRepository,
    private readonly audit: AuditLogger = NO_AUDIT,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async execute(tenantId: string, customerId: string, confirmName: unknown): Promise<ErasedCustomer> {
    assertUuid(customerId, 'customerId');
    if (typeof confirmName !== 'string' || confirmName.trim() === '') throw new ValidationError('confirmName must be the exact name of the customer');

    return this.runner.run(tenantId, async () => {
      const customer = await this.customers.findById(customerId);
      if (!customer) throw new NotFoundError('Customer', customerId);
      if (customer.erasedAt) throw new BusinessRuleError('the personal data of this customer was already erased');
      if (confirmName.trim() !== customer.name.trim()) throw new ValidationError('confirmName does not match the name of the customer');
      const open = await this.privacy.countOpenOrders(customerId);
      if (open > 0) {
        throw new BusinessRuleError(`the customer has ${open} order(s) in progress: complete or cancel them before erasing the data`);
      }

      const erased = await this.privacy.erase(customerId);
      const now = this.now();
      await this.customers.update(eraseCustomer(customer, now));
      await this.audit.record({
        tenantId,
        action: AUDIT_ACTIONS.customerErased,
        entityType: 'customer',
        entityId: customerId,
        summary: 'Personal data of a customer erased (LGPD)',
        changes: {
          orders: { after: erased.orders },
          conversations: { after: erased.conversations },
          orderRequests: { after: erased.orderRequests },
        },
      });
      return { customerId, erasedAt: now, erased };
    });
  }
}
