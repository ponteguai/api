import { BusinessRuleError, ValidationError } from '../../../shared/domain/errors';
import { optionalText, requireText } from '../../../shared/domain/validation';

export type CustomerKind = 'retail' | 'wholesale';

export interface Customer {
  id: string;
  tenantId: string;
  name: string;
  phone: string | null;
  email: string | null;
  kind: CustomerKind;
  /** Set when the customer's personal data was erased (LGPD); the record is then anonymized and read-only. */
  erasedAt: Date | null;
  createdAt: Date;
}

/** Shown in place of the name of an erased customer. */
export const ERASED_CUSTOMER_NAME = 'Cliente removido';

const PHONE_RE = /^\+?[0-9 ()-]{8,20}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface CustomerUpdateInput {
  name?: unknown;
  phone?: unknown;
  email?: unknown;
  kind?: unknown;
}

/** Partial update: a missing field is kept; `null` clears phone and e-mail. */
export function applyCustomerUpdate(customer: Customer, input: CustomerUpdateInput): Customer {
  if (customer.erasedAt) throw new BusinessRuleError('the personal data of this customer was erased: it cannot be edited');
  if (Object.values(input).every((value) => value === undefined)) throw new ValidationError('nothing to update');
  const next = { ...customer };

  if (input.name !== undefined) next.name = requireText(input.name, 'name', 1, 200);
  if (input.phone !== undefined) {
    const phone = optionalText(input.phone, 'phone', 20);
    if (phone !== null && !PHONE_RE.test(phone)) throw new ValidationError('phone is invalid');
    next.phone = phone;
  }
  if (input.email !== undefined) {
    const email = optionalText(input.email, 'email', 254);
    if (email !== null && !EMAIL_RE.test(email)) throw new ValidationError('email is invalid');
    next.email = email?.toLowerCase() ?? null;
  }
  if (input.kind !== undefined) {
    if (input.kind !== 'retail' && input.kind !== 'wholesale') throw new ValidationError('kind must be retail or wholesale');
    next.kind = input.kind;
  }
  return next;
}

export function newCustomer(
  input: { id: string; tenantId: string; name: unknown; phone?: unknown; email?: unknown; kind?: unknown },
  now: Date,
): Customer {
  const phone = optionalText(input.phone, 'phone', 20);
  if (phone !== null && !PHONE_RE.test(phone)) throw new ValidationError('phone is invalid');

  const email = optionalText(input.email, 'email', 254);
  if (email !== null && !EMAIL_RE.test(email)) throw new ValidationError('email is invalid');

  const kind = input.kind ?? 'retail';
  if (kind !== 'retail' && kind !== 'wholesale') throw new ValidationError('kind must be retail or wholesale');

  return {
    id: input.id,
    tenantId: input.tenantId,
    name: requireText(input.name, 'name', 1, 200),
    phone,
    email: email?.toLowerCase() ?? null,
    kind,
    erasedAt: null,
    createdAt: now,
  };
}

/** The anonymized record of a customer whose personal data was erased. */
export function eraseCustomer(customer: Customer, now: Date): Customer {
  return { ...customer, name: ERASED_CUSTOMER_NAME, phone: null, email: null, erasedAt: now };
}
