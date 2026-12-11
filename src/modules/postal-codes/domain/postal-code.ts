import { ValidationError } from '../../../shared/domain/errors';
import { STATES } from '../../orders/domain/shipping-address';

/** What a CEP tells about an address: enough to prefill a form (the buyer still types the number). */
export interface PostalCodeAddress {
  /** 00000-000 */
  postalCode: string;
  /** Null for CEPs that cover a whole city ("CEP geral"). */
  street: string | null;
  neighborhood: string | null;
  city: string;
  /** UF, 2 uppercase letters */
  state: string;
}

/** "85851-000", "85851000", " 85.851-000 " -> "85851000". Anything else is a ValidationError. */
export function normalizePostalCode(value: unknown): string {
  const digits = typeof value === 'string' ? value.replace(/[\s.-]/g, '') : '';
  if (!/^\d{8}$/.test(digits)) throw new ValidationError('postal code (CEP) must have 8 digits');
  return digits;
}

export function formatPostalCode(digits: string): string {
  return `${digits.slice(0, 5)}-${digits.slice(5)}`;
}

const MAX_TEXT = 200;

/** Provider text is untrusted: plain single-line text, bounded, empty becomes null. */
function cleanText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  const text = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT);
  return text === '' ? null : text;
}

/** Builds the answer from a provider's fields; null when they do not describe a valid address for that CEP. */
export function toPostalCodeAddress(
  digits: string,
  fields: { street: unknown; neighborhood: unknown; city: unknown; state: unknown },
): PostalCodeAddress | null {
  const city = cleanText(fields.city);
  const state = typeof fields.state === 'string' ? fields.state.trim().toUpperCase() : '';
  if (!city || !STATES.has(state)) return null;
  return {
    postalCode: formatPostalCode(digits),
    street: cleanText(fields.street),
    neighborhood: cleanText(fields.neighborhood),
    city,
    state,
  };
}
