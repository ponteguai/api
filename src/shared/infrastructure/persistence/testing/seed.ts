import { randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { CreateCustomer } from '../../../../modules/customers/application/use-cases';
import { DrizzleCustomerRepository } from '../../../../modules/customers/infrastructure/drizzle-customer.repository';
import { CreateTenantForUser, UpsertClerkUser } from '../../../../modules/identity/application/account-use-cases';
import { DrizzleMembershipRepository, DrizzleUserRepository } from '../../../../modules/identity/infrastructure/drizzle-identity.repositories';
import { AddShipment, CreateOrder, MarkOrderPaid } from '../../../../modules/orders/application/use-cases';
import { DrizzleOrderRepository, DrizzleOrderingCatalog } from '../../../../modules/orders/infrastructure/drizzle-order.repository';
import { CreateStore } from '../../../../modules/tenancy/application/use-cases';
import { DrizzleStoreRepository, DrizzleTenantRepository } from '../../../../modules/tenancy/infrastructure/drizzle-repositories';
import * as schema from '../schema';
import { TenantDatabase } from '../tenant-database';

/** Seeds tenants, stores, customers, paid orders and shipments through the real use cases (DB suites only). */
export function createSeedKit(url: string) {
  const pool = new Pool({ connectionString: url, max: 10 });
  const db = new TenantDatabase(drizzle({ client: pool, schema }));
  const orders = () => new DrizzleOrderRepository(db);

  async function tenant(name = 'Tenant') {
    const user = await new UpsertClerkUser(db, new DrizzleUserRepository(db)).execute({
      clerkUserId: `user_${randomUUID()}`,
      email: `owner-${randomUUID().slice(0, 8)}@example.com`,
      emailVerified: true,
      name: 'Owner',
    });
    const created = await new CreateTenantForUser(db, new DrizzleTenantRepository(db), new DrizzleMembershipRepository(db)).execute(user.id, { name });
    const store = await new CreateStore(db, new DrizzleStoreRepository(db)).execute(created.id, { name: 'Loja', slug: `s-${randomUUID().slice(0, 8)}` });
    return { user, tenant: created, store };
  }

  async function paidOrder(tenantId: string, storeId: string, options: { email?: string | null; totalCents?: number } = {}) {
    const customer = await new CreateCustomer(db, new DrizzleCustomerRepository(db)).execute(tenantId, {
      name: 'Maria Compradora',
      ...(options.email === null ? { phone: '+55 45 99999-0000' } : { email: options.email ?? `maria-${randomUUID().slice(0, 8)}@example.com` }),
    });
    const order = await new CreateOrder(db, orders(), new DrizzleOrderingCatalog(db)).execute(tenantId, {
      storeId,
      customerId: customer.id,
      items: [{ description: 'Capinha', unitPriceCents: (options.totalCents ?? 5000) / 2, quantity: 2 }],
    });
    const paid = await new MarkOrderPaid(db, orders()).execute(tenantId, order.id);
    return { customer, order: paid };
  }

  async function shipment(tenantId: string, order: { id: string; items: { id: string }[] }) {
    return new AddShipment(db, orders()).execute(tenantId, order.id, { items: [{ orderItemId: order.items[0]!.id, quantity: 2 }], carrier: 'Correios', trackingCode: 'AB123456789BR' });
  }

  return { pool, db, orders, tenant, paidOrder, shipment, close: () => pool.end() };
}

/** Drizzle wraps the driver error: the Postgres message is on `cause`. */
export const causedBy = (pattern: RegExp) => (error: unknown) => {
  const cause = (error as { cause?: { message?: string } }).cause?.message ?? (error as Error).message;
  if (!pattern.test(cause)) throw new Error(`expected database error matching ${String(pattern)}, got: ${cause}`);
  return true;
};
