import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { BusinessRuleError, NotFoundError, ValidationError } from '../../../shared/domain/errors';
import { type AuditLogger } from '../../audit/application/audit';
import type { AuditEntry } from '../../audit/domain/audit';
import type { Customer } from '../domain/customer';
import type { CustomerRepository } from './ports';
import type { CustomerDataExport, CustomerPrivacyRepository } from './privacy-ports';
import { EraseCustomerData, ExportCustomerData } from './privacy-use-cases';

const TENANT = '00000000-0000-4000-8000-000000000001';
const CUSTOMER = '00000000-0000-4000-8000-000000000002';
const NOW = new Date('2030-03-04T15:00:00Z');
const runner = {
  run: <T>(_t: string, work: () => Promise<T>) => work(),
  runAsUser: <T>(_u: string, work: () => Promise<T>) => work(),
  runAsSystem: <T>(work: () => Promise<T>) => work(),
};

describe('LGPD export and erasure of a customer', () => {
  let customer: Customer;
  let openOrders: number;
  let erased: number;
  let audit: AuditEntry[];

  const customers = {
    findById: async (id: string) => (id === customer.id ? customer : null),
    update: async (next: Customer) => {
      customer = next;
    },
  } as unknown as CustomerRepository;
  const privacy: CustomerPrivacyRepository = {
    collect: async () => ({ generatedAt: NOW, customer: { id: customer.id, name: customer.name }, orders: [{}, {}], orderRequests: [], conversations: [{}] }) as unknown as CustomerDataExport,
    countOpenOrders: async () => openOrders,
    erase: async () => {
      erased += 1;
      return { orders: 2, shipments: 1, orderRequests: 1, conversations: 1, messages: 9 };
    },
  };
  const auditor: AuditLogger = { record: async (entry: AuditEntry) => void audit.push(entry), recordDetached: async () => undefined };
  const exporter = () => new ExportCustomerData(runner, customers, privacy, auditor, () => NOW);
  const eraser = () => new EraseCustomerData(runner, customers, privacy, auditor, () => NOW);

  beforeEach(() => {
    customer = { id: CUSTOMER, tenantId: TENANT, name: 'Maria Souza', phone: '+55 45 99999-0000', email: 'maria@example.com', kind: 'retail', erasedAt: null, createdAt: NOW };
    openOrders = 0;
    erased = 0;
    audit = [];
  });

  it('exports the data and audits it with counts only, never the data itself', async () => {
    const data = await exporter().execute(TENANT, CUSTOMER);
    assert.equal(data.customer.name, 'Maria Souza');
    assert.equal(audit.length, 1);
    assert.equal(audit[0]!.action, 'customer.exported');
    assert.deepEqual(audit[0]!.changes, { orders: { after: 2 }, conversations: { after: 1 } });
    assert.ok(!JSON.stringify(audit).includes('Maria'));
  });

  it('refuses to export or erase what does not exist or was already erased', async () => {
    await assert.rejects(exporter().execute(TENANT, '00000000-0000-4000-8000-0000000000ff'), NotFoundError);
    customer = { ...customer, erasedAt: NOW };
    await assert.rejects(exporter().execute(TENANT, CUSTOMER), BusinessRuleError);
    await assert.rejects(eraser().execute(TENANT, CUSTOMER, 'Maria Souza'), BusinessRuleError);
  });

  it('erases only when the exact name is repeated, anonymizing the customer and auditing without personal data', async () => {
    await assert.rejects(eraser().execute(TENANT, CUSTOMER, ''), ValidationError);
    await assert.rejects(eraser().execute(TENANT, CUSTOMER, 'maria'), ValidationError);
    await assert.rejects(eraser().execute(TENANT, CUSTOMER, undefined), ValidationError);
    assert.equal(erased, 0);

    const result = await eraser().execute(TENANT, CUSTOMER, '  Maria Souza ');
    assert.equal(erased, 1);
    assert.deepEqual(result, { customerId: CUSTOMER, erasedAt: NOW, erased: { orders: 2, shipments: 1, orderRequests: 1, conversations: 1, messages: 9 } });
    assert.deepEqual([customer.name, customer.phone, customer.email, customer.erasedAt], ['Cliente removido', null, null, NOW]);
    assert.equal(audit[0]!.action, 'customer.erased');
    assert.ok(!JSON.stringify(audit).includes('Maria'));
  });

  it('refuses while the customer has orders in progress, and erases nothing', async () => {
    openOrders = 2;
    await assert.rejects(eraser().execute(TENANT, CUSTOMER, 'Maria Souza'), /2 order\(s\) in progress/);
    assert.equal(erased, 0);
    assert.equal(customer.erasedAt, null);
  });
});
