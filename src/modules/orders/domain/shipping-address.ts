import { ValidationError } from '../../../shared/domain/errors';
import { optionalText, requireText } from '../../../shared/domain/validation';

/** Brazilian delivery address of the person who receives the goods (often not the buyer). */
export interface ShippingAddress {
  recipientName: string;
  /** CEP, 8 digits */
  postalCode: string;
  street: string;
  number: string;
  complement: string | null;
  neighborhood: string;
  city: string;
  /** UF, 2 uppercase letters */
  state: string;
}

export const STATES: ReadonlySet<string> = new Set([
  'AC', 'AL', 'AP', 'AM', 'BA', 'CE', 'DF', 'ES', 'GO', 'MA', 'MT', 'MS', 'MG', 'PA', 'PB', 'PR', 'PE', 'PI', 'RJ', 'RN', 'RS',
  'RO', 'RR', 'SC', 'SP', 'SE', 'TO',
]);

/**
 * Validates and normalizes an address. `undefined`/`null` mean "no address" (pickup, or not informed yet).
 * Throws a ValidationError naming the field, so API and storefront can point at it.
 */
export function parseShippingAddress(value: unknown): ShippingAddress | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) throw new ValidationError('shippingAddress must be an object');
  const raw = value as Record<string, unknown>;

  const postalCode = typeof raw.postalCode === 'string' ? raw.postalCode.replace(/\D/g, '') : '';
  if (postalCode.length !== 8) throw new ValidationError('shippingAddress.postalCode must have 8 digits (CEP)');

  const state = typeof raw.state === 'string' ? raw.state.trim().toUpperCase() : '';
  if (!STATES.has(state)) throw new ValidationError('shippingAddress.state must be a Brazilian state code (UF)');

  return {
    recipientName: requireText(raw.recipientName, 'shippingAddress.recipientName', 2, 120),
    postalCode,
    street: requireText(raw.street, 'shippingAddress.street', 1, 160),
    number: requireText(raw.number, 'shippingAddress.number', 1, 20),
    complement: optionalText(raw.complement, 'shippingAddress.complement', 80),
    neighborhood: requireText(raw.neighborhood, 'shippingAddress.neighborhood', 1, 80),
    city: requireText(raw.city, 'shippingAddress.city', 1, 80),
    state,
  };
}
