import { ValidationError } from '../../../shared/domain/errors';
import { optionalText } from '../../../shared/domain/validation';
import { parseOrigin } from '../../domains/domain/cors';

/** What a store shows publicly (storefronts read it) plus where its own frontends may call the API from. */
export interface StoreSettings {
  description: string | null;
  logoUrl: string | null;
  /** `#rrggbb` */
  primaryColor: string | null;
  /** Public. Also the Reply-To of the order confirmation e-mails buyers receive. */
  contactEmail: string | null;
  /** Public (shown to buyers, e.g. as a WhatsApp link). */
  contactPhone: string | null;
  /** Extra https origins whose pages may call the public API for this store (a frontend hosted elsewhere). */
  allowedOrigins: string[];
  /** E-mail the buyer when a shipment is shipped, delivered or has a problem (only when the order has a buyer e-mail). */
  notifyBuyersOnShipment: boolean;
  /** E-mail the buyer when a refund of their order succeeded (only when the order has a buyer e-mail). */
  notifyBuyersOnRefund: boolean;
  /** WhatsApp the buyer when their order is received (only when the order has a phone and the store has a connected channel). */
  notifyBuyersWhatsappOnOrder: boolean;
  /** WhatsApp the buyer when a shipment is shipped, delivered or has a problem. */
  notifyBuyersWhatsappOnShipment: boolean;
  /** WhatsApp the buyer when a refund of their order succeeded. */
  notifyBuyersWhatsappOnRefund: boolean;
}

export const EMPTY_STORE_SETTINGS: StoreSettings = {
  description: null,
  logoUrl: null,
  primaryColor: null,
  contactEmail: null,
  contactPhone: null,
  allowedOrigins: [],
  notifyBuyersOnShipment: true,
  notifyBuyersOnRefund: true,
  // Off until the owner opts in: a WhatsApp message to a buyer comes from the store's own number
  notifyBuyersWhatsappOnOrder: false,
  notifyBuyersWhatsappOnShipment: false,
  notifyBuyersWhatsappOnRefund: false,
};

export const MAX_ALLOWED_ORIGINS = 10;

export type StoreSettingsInput = { [K in keyof StoreSettings]?: unknown };

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_RE = /^\+?[0-9 ()-]{8,30}$/;
const COLOR_RE = /^#[0-9a-f]{6}$/;

function parseLogoUrl(value: unknown, isOwnUrl: (url: string) => boolean): string | null {
  const text = optionalText(value, 'logoUrl', 500);
  if (text === null) return null;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new ValidationError('logoUrl must be a valid URL');
  }
  if (url.username || url.password) throw new ValidationError('logoUrl must be an https URL');
  // Our own storage may be plain http in local development
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isOwnUrl(url.href))) throw new ValidationError('logoUrl must be an https URL');
  return url.href;
}

function parseAllowedOrigins(value: unknown): string[] {
  if (!Array.isArray(value)) throw new ValidationError('allowedOrigins must be a list');
  if (value.length > MAX_ALLOWED_ORIGINS) throw new ValidationError(`allowedOrigins accepts at most ${MAX_ALLOWED_ORIGINS} origins`);
  const origins = value.map((raw) => {
    const parsed = typeof raw === 'string' ? parseOrigin(raw.trim()) : null;
    if (!parsed) throw new ValidationError('each allowed origin must look like https://shop.example.com (no path, query or credentials)');
    if (parsed.loopback) throw new ValidationError('localhost is always allowed: do not list it');
    if (!parsed.origin.startsWith('https://')) throw new ValidationError('allowed origins must use https');
    return parsed.origin;
  });
  return [...new Set(origins)];
}

/**
 * Applies a partial update: a missing field keeps its value, `null` (or an empty string) clears it.
 * Everything is validated here, so repositories only store what is already safe to render.
 */
export function applyStoreSettings(current: StoreSettings, input: StoreSettingsInput, options: { isOwnUrl?: (url: string) => boolean } = {}): StoreSettings {
  const next = { ...current };

  if (input.description !== undefined) next.description = optionalText(input.description, 'description', 500);
  if (input.logoUrl !== undefined) next.logoUrl = parseLogoUrl(input.logoUrl, options.isOwnUrl ?? (() => false));

  if (input.primaryColor !== undefined) {
    const color = optionalText(input.primaryColor, 'primaryColor', 7)?.toLowerCase() ?? null;
    if (color !== null && !COLOR_RE.test(color)) throw new ValidationError('primaryColor must look like #1a2b3c');
    next.primaryColor = color;
  }

  if (input.contactEmail !== undefined) {
    const email = optionalText(input.contactEmail, 'contactEmail', 200)?.toLowerCase() ?? null;
    if (email !== null && !EMAIL_RE.test(email)) throw new ValidationError('contactEmail is not a valid e-mail');
    next.contactEmail = email;
  }

  if (input.contactPhone !== undefined) {
    const phone = optionalText(input.contactPhone, 'contactPhone', 30);
    if (phone !== null && !PHONE_RE.test(phone)) throw new ValidationError('contactPhone must have 8-30 digits, with an optional + and separators');
    next.contactPhone = phone;
  }

  if (input.allowedOrigins !== undefined) next.allowedOrigins = parseAllowedOrigins(input.allowedOrigins);
  if (input.notifyBuyersOnShipment !== undefined) {
    if (typeof input.notifyBuyersOnShipment !== 'boolean') throw new ValidationError('notifyBuyersOnShipment must be true or false');
    next.notifyBuyersOnShipment = input.notifyBuyersOnShipment;
  }
  if (input.notifyBuyersOnRefund !== undefined) {
    if (typeof input.notifyBuyersOnRefund !== 'boolean') throw new ValidationError('notifyBuyersOnRefund must be true or false');
    next.notifyBuyersOnRefund = input.notifyBuyersOnRefund;
  }
  for (const key of ['notifyBuyersWhatsappOnOrder', 'notifyBuyersWhatsappOnShipment', 'notifyBuyersWhatsappOnRefund'] as const) {
    if (input[key] === undefined) continue;
    if (typeof input[key] !== 'boolean') throw new ValidationError(`${key} must be true or false`);
    next[key] = input[key];
  }
  return next;
}
