import { Inject, Injectable } from '@nestjs/common';
import { asc, count, eq, ilike, or, sql, type SQL } from 'drizzle-orm';
import * as schema from '../../../shared/infrastructure/persistence/schema';
import { TenantDatabase } from '../../../shared/infrastructure/persistence/tenant-database';
import type { CustomerFilter, CustomerRepository } from '../application/ports';
import type { Customer, CustomerKind } from '../domain/customer';

@Injectable()
export class DrizzleCustomerRepository implements CustomerRepository {
  constructor(@Inject(TenantDatabase) private readonly db: TenantDatabase) {}

  async insert(customer: Customer): Promise<void> {
    await this.db.tx.insert(schema.customers).values({ ...customer });
  }

  async findByContact(contact: { email: string | null; phone: string | null }): Promise<Customer | null> {
    const digits = contact.phone?.replace(/\D/g, '') ?? '';
    const conditions: SQL[] = [];
    if (contact.email) conditions.push(eq(schema.customers.email, contact.email.toLowerCase()));
    // Compare the last 10 digits (DDD + number) so "+55 45 9..." and "(45) 9..." are the same person
    if (digits.length >= 10) {
      conditions.push(sql`right(regexp_replace(${schema.customers.phone}, '\\D', '', 'g'), 10) = ${digits.slice(-10)}`);
    }
    if (conditions.length === 0) return null;

    const [row] = await this.db.tx
      .select()
      .from(schema.customers)
      .where(or(...conditions))
      .orderBy(asc(schema.customers.createdAt))
      .limit(1);
    return row ? { ...row, kind: row.kind as CustomerKind } : null;
  }

  async update(customer: Customer): Promise<void> {
    await this.db.tx
      .update(schema.customers)
      .set({ name: customer.name, phone: customer.phone, email: customer.email, kind: customer.kind, erasedAt: customer.erasedAt })
      .where(eq(schema.customers.id, customer.id));
  }

  async findById(id: string): Promise<Customer | null> {
    const [row] = await this.db.tx.select().from(schema.customers).where(eq(schema.customers.id, id));
    return row ? { ...row, kind: row.kind as CustomerKind } : null;
  }

  async list({ limit, offset, search }: CustomerFilter): Promise<Customer[]> {
    const rows = await this.db.tx
      .select()
      .from(schema.customers)
      .where(this.matching(search))
      .orderBy(asc(schema.customers.name), asc(schema.customers.id))
      .limit(limit)
      .offset(offset);
    return rows.map((row) => ({ ...row, kind: row.kind as CustomerKind }));
  }

  async count({ search }: Pick<CustomerFilter, 'search'>): Promise<number> {
    const [row] = await this.db.tx.select({ total: count() }).from(schema.customers).where(this.matching(search));
    return row?.total ?? 0;
  }

  private matching(search: string | undefined): SQL | undefined {
    const escaped = search?.replace(/[\\%_]/g, '\\$&');
    const digits = search?.replace(/\D/g, '') ?? '';
    return escaped
      ? or(
          ilike(schema.customers.name, `%${escaped}%`),
          ilike(schema.customers.email, `%${escaped}%`),
          digits.length >= 4 ? sql`regexp_replace(${schema.customers.phone}, '\\D', '', 'g') like ${`%${digits}%`}` : undefined,
        )
      : undefined;
  }
}
