import { createHash, randomBytes } from 'node:crypto';
import { ValidationError } from '../../../shared/domain/errors';
import { assertPositiveInt, isUuid } from '../../../shared/domain/validation';

export const MAX_CART_LINES = 50;
export const MAX_LINE_QUANTITY = 1000;

/** A product as published in one store, already priced for that store. */
export interface CatalogEntry {
  productId: string;
  sku: string;
  name: string;
  description: string | null;
  brand: string | null;
  tags: string[];
  imageUrls: string[];
  priceCents: number;
}

export interface CartLineInput {
  productId: unknown;
  quantity: unknown;
}

export interface PricedLine {
  productId: string;
  name: string;
  quantity: number;
  unitPriceCents: number;
  lineTotalCents: number;
}

export interface PricedCart {
  lines: PricedLine[];
  totalCents: number;
}

/**
 * Prices a cart exclusively from the store's published catalog: the caller only chooses products and quantities.
 * Repeated products are merged.
 */
export function priceCart(input: unknown, catalog: ReadonlyMap<string, CatalogEntry>): PricedCart {
  if (!Array.isArray(input) || input.length === 0) throw new ValidationError('the cart is empty');
  if (input.length > MAX_CART_LINES) throw new ValidationError(`a cart can have at most ${MAX_CART_LINES} lines`);

  const quantities = new Map<string, number>();
  for (const [index, raw] of (input as CartLineInput[]).entries()) {
    const line = raw ?? ({} as CartLineInput);
    if (!isUuid(line.productId)) throw new ValidationError(`items[${index}].productId must be a valid id`);
    assertPositiveInt(line.quantity, `items[${index}].quantity`);
    const total = (quantities.get(line.productId) ?? 0) + line.quantity;
    if (total > MAX_LINE_QUANTITY) throw new ValidationError(`quantity per product is limited to ${MAX_LINE_QUANTITY}`);
    quantities.set(line.productId, total);
  }

  const lines: PricedLine[] = [];
  for (const [productId, quantity] of quantities) {
    const entry = catalog.get(productId);
    if (!entry) throw new ValidationError(`product ${productId} is not available in this store`);
    lines.push({
      productId,
      name: entry.name,
      quantity,
      unitPriceCents: entry.priceCents,
      lineTotalCents: quantity * entry.priceCents,
    });
  }

  const totalCents = lines.reduce((sum, line) => sum + line.lineTotalCents, 0);
  if (!Number.isSafeInteger(totalCents)) throw new ValidationError('cart total is too large');
  return { lines, totalCents };
}

const TOKEN_LENGTH = 43; // 32 bytes, base64url

export function newOrderAccessToken(): { token: string; tokenHash: string } {
  const token = randomBytes(32).toString('base64url');
  return { token, tokenHash: hashOrderAccessToken(token) };
}

export function hashOrderAccessToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function isWellFormedOrderToken(token: unknown): token is string {
  return typeof token === 'string' && token.length === TOKEN_LENGTH && /^[A-Za-z0-9_-]+$/.test(token);
}

export interface CheckoutCustomerInput {
  name: unknown;
  email?: unknown;
  phone?: unknown;
}

export function assertHasContact(customer: CheckoutCustomerInput): void {
  const has = (value: unknown) => typeof value === 'string' && value.trim() !== '';
  if (!has(customer.email) && !has(customer.phone)) throw new ValidationError('provide a phone or an email');
}
