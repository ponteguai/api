import type { Customer } from '../domain/customer';

export interface CustomerFilter {
  limit: number;
  offset: number;
  /** Case-insensitive match on name, e-mail or the digits of the phone. */
  search?: string;
}

export interface CustomerRepository {
  insert(customer: Customer): Promise<void>;
  update(customer: Customer): Promise<void>;
  findById(id: string): Promise<Customer | null>;
  list(filter: CustomerFilter): Promise<Customer[]>;
  /** Rows matching `search`, ignoring paging. */
  count(filter: Pick<CustomerFilter, 'search'>): Promise<number>;
  /** Matches by (lowercased) email or by the digits of the phone number. */
  findByContact(contact: { email: string | null; phone: string | null }): Promise<Customer | null>;
}

export const CUSTOMER_REPOSITORY = Symbol('CustomerRepository');
