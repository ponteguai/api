import { ValidationError } from '../../../shared/domain/errors';
import { optionalText } from '../../../shared/domain/validation';
import { parseOrigin } from '../../domains/domain/cors';
import { parseBanners, type StoreBanner } from './store-banners';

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
  /** The address of the store's own frontend (an https origin), or null when the platform serves the store. Buyer e-mails and the storefront's notice point there; it can also call the public API. */
  externalFrontendUrl: string | null;
  /** Extra https origins that are "also allowed" to call the public API for this store (at most 3; only with an `externalFrontendUrl`). */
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
  /** WhatsApp the buyer a reminder when an order with a payment link stays unpaid (only when the order has a phone and the store has a connected channel). */
  notifyBuyersWhatsappOnUnpaid: boolean;
  /** A staff number that gets a WhatsApp message (from the store's channel) when the agent hands a conversation over to a person. Private. */
  handoffAlertPhone: string | null;
  /** E-mail the buyer a request to rate the order a day after it was delivered, and a reminder a few days later (only when the order has a buyer e-mail). */
  notifyBuyersReviewEmail: boolean;
  /** WhatsApp the buyer the same request and reminder (only when the order has a phone and the store has a connected channel). */
  notifyBuyersReviewWhatsapp: boolean;
  /** Banners of the home page, in display order (at most 6). The public profile shows only the visible ones. */
  banners: StoreBanner[];
}

export const EMPTY_STORE_SETTINGS: StoreSettings = {
  description: null,
  logoUrl: null,
  primaryColor: null,
  contactEmail: null,
  contactPhone: null,
  externalFrontendUrl: null,
  allowedOrigins: [],
  notifyBuyersOnShipment: true,
  notifyBuyersOnRefund: true,
  // Off until the owner opts in: a WhatsApp message to a buyer comes from the store's own number
  notifyBuyersWhatsappOnOrder: false,
  notifyBuyersWhatsappOnShipment: false,
  notifyBuyersWhatsappOnRefund: false,
  notifyBuyersWhatsappOnUnpaid: false,
  handoffAlertPhone: null,
  notifyBuyersReviewEmail: true,
  notifyBuyersReviewWhatsapp: false,
  banners: [],
};

export const MAX_ALLOWED_ORIGINS = 3;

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

function parseOneOrigin(raw: unknown, field: string): string {
  const parsed = typeof raw === 'string' ? parseOrigin(raw.trim()) : null;
  if (!parsed) throw new ValidationError(`${field} must look like https://shop.example.com (no path, query or credentials)`);
  if (parsed.loopback) throw new ValidationError('localhost is always allowed: do not list it');
  if (!parsed.origin.startsWith('https://')) throw new ValidationError(`${field} must use https`);
  return parsed.origin;
}

function parseExternalFrontendUrl(value: unknown): string | null {
  const text = optionalText(value, 'externalFrontendUrl', 200);
  return text === null ? null : parseOneOrigin(text, 'externalFrontendUrl');
}

function parseAllowedOrigins(value: unknown): string[] {
  if (!Array.isArray(value)) throw new ValidationError('allowedOrigins must be a list');
  if (value.length > MAX_ALLOWED_ORIGINS) throw new ValidationError(`allowedOrigins accepts at most ${MAX_ALLOWED_ORIGINS} origins`);
  return [...new Set(value.map((raw) => parseOneOrigin(raw, 'each allowed origin')))];
}


/**
 * Applies a partial update: a missing field keeps its value, `null` (or an empty string) clears it.
 * Everything is validated here, so repositories only store what is already safe to render.
 */
export function applyStoreSettings(current: StoreSettings, input: StoreSettingsInput, options: { isOwnUrl?: (url: string) => boolean; newId?: () => string } = {}): StoreSettings {
  const next = { ...current };

  if (input.description !== undefined) next.description = optionalText(input.description, 'description', 500);
  if (input.logoUrl !== undefined) next.logoUrl = parseLogoUrl(input.logoUrl, options.isOwnUrl ?? (() => false));
  if (input.banners !== undefined) next.banners = parseBanners(input.banners, options);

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

  if (input.handoffAlertPhone !== undefined) {
    const phone = optionalText(input.handoffAlertPhone, 'handoffAlertPhone', 30);
    if (phone !== null && !PHONE_RE.test(phone)) throw new ValidationError('handoffAlertPhone must have 8-30 digits, with an optional + and separators');
    next.handoffAlertPhone = phone;
  }

  if (input.externalFrontendUrl !== undefined) next.externalFrontendUrl = parseExternalFrontendUrl(input.externalFrontendUrl);
  if (input.allowedOrigins !== undefined) next.allowedOrigins = parseAllowedOrigins(input.allowedOrigins);
  // The main address is never repeated among the extra ones, and extras need a main address
  next.allowedOrigins = next.allowedOrigins.filter((origin) => origin !== next.externalFrontendUrl);
  if (next.externalFrontendUrl === null) {
    if (next.allowedOrigins.length > 0 && input.allowedOrigins !== undefined) {
      throw new ValidationError('allowedOrigins needs an externalFrontendUrl: set the main address first');
    }
    next.allowedOrigins = [];
  }
  if (input.notifyBuyersOnShipment !== undefined) {
    if (typeof input.notifyBuyersOnShipment !== 'boolean') throw new ValidationError('notifyBuyersOnShipment must be true or false');
    next.notifyBuyersOnShipment = input.notifyBuyersOnShipment;
  }
  if (input.notifyBuyersOnRefund !== undefined) {
    if (typeof input.notifyBuyersOnRefund !== 'boolean') throw new ValidationError('notifyBuyersOnRefund must be true or false');
    next.notifyBuyersOnRefund = input.notifyBuyersOnRefund;
  }
  for (const key of ['notifyBuyersWhatsappOnOrder', 'notifyBuyersWhatsappOnShipment', 'notifyBuyersWhatsappOnRefund', 'notifyBuyersWhatsappOnUnpaid', 'notifyBuyersReviewEmail', 'notifyBuyersReviewWhatsapp'] as const) {
    if (input[key] === undefined) continue;
    if (typeof input[key] !== 'boolean') throw new ValidationError(`${key} must be true or false`);
    next[key] = input[key];
  }
  return next;
}
