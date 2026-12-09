import { ValidationError } from '../../../shared/domain/errors';
import { assertCents, optionalText, requireText } from '../../../shared/domain/validation';

export interface Product {
  id: string;
  tenantId: string;
  sku: string;
  name: string;
  description: string | null;
  retailPriceCents: number;
  wholesalePriceCents: number | null;
  active: boolean;
  imageUrls: string[];
  createdAt: Date;
}

const SKU_RE = /^[A-Za-z0-9._-]{1,64}$/;
const MAX_IMAGES = 8;

export interface NewProductInput {
  id: string;
  tenantId: string;
  sku: unknown;
  name: unknown;
  description?: unknown;
  retailPriceCents: unknown;
  wholesalePriceCents?: unknown;
  imageUrls?: unknown;
}

/** Product images are referenced by https URL (hosted by the tenant or a storage bucket) or live in our own storage. */
export function parseImageUrls(value: unknown, isOwnUrl: (url: string) => boolean = () => false): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > MAX_IMAGES) {
    throw new ValidationError(`imageUrls must be a list of at most ${MAX_IMAGES} URLs`);
  }
  return value.map((entry, index) => {
    const text = requireText(entry, `imageUrls[${index}]`, 10, 500);
    let url: URL;
    try {
      url = new URL(text);
    } catch {
      throw new ValidationError(`imageUrls[${index}] is not a valid URL`);
    }
    if (url.protocol !== 'https:' && !isOwnUrl(url.toString())) throw new ValidationError(`imageUrls[${index}] must use https`);
    return url.toString();
  });
}

export interface ProductParseOptions {
  /** Our own storage URLs are accepted even without https (local development). */
  isOwnUrl?: (url: string) => boolean;
}

export function newProduct(input: NewProductInput, now: Date, options: ProductParseOptions = {}): Product {
  const sku = requireText(input.sku, 'sku', 1, 64);
  if (!SKU_RE.test(sku)) throw new ValidationError('sku may only contain letters, digits, dot, underscore and hyphen');

  assertCents(input.retailPriceCents, 'retailPriceCents');
  let wholesale: number | null = null;
  if (input.wholesalePriceCents !== undefined && input.wholesalePriceCents !== null) {
    assertCents(input.wholesalePriceCents, 'wholesalePriceCents');
    wholesale = input.wholesalePriceCents;
  }

  return {
    id: input.id,
    tenantId: input.tenantId,
    sku,
    name: requireText(input.name, 'name', 1, 200),
    description: optionalText(input.description, 'description', 5000),
    retailPriceCents: input.retailPriceCents,
    wholesalePriceCents: wholesale,
    active: true,
    imageUrls: parseImageUrls(input.imageUrls, options.isOwnUrl),
    createdAt: now,
  };
}

export interface ProductUpdateInput {
  sku?: unknown;
  name?: unknown;
  description?: unknown;
  retailPriceCents?: unknown;
  wholesalePriceCents?: unknown;
  imageUrls?: unknown;
  active?: unknown;
}

/** Partial update: a missing field is kept; `null` clears the optional ones (description, wholesale price, images). */
export function applyProductUpdate(product: Product, input: ProductUpdateInput, options: ProductParseOptions = {}): Product {
  if (Object.values(input).every((value) => value === undefined)) throw new ValidationError('nothing to update');
  const next = { ...product };

  if (input.sku !== undefined) {
    const sku = requireText(input.sku, 'sku', 1, 64);
    if (!SKU_RE.test(sku)) throw new ValidationError('sku may only contain letters, digits, dot, underscore and hyphen');
    next.sku = sku;
  }
  if (input.name !== undefined) next.name = requireText(input.name, 'name', 1, 200);
  if (input.description !== undefined) next.description = optionalText(input.description, 'description', 5000);
  if (input.retailPriceCents !== undefined) {
    assertCents(input.retailPriceCents, 'retailPriceCents');
    next.retailPriceCents = input.retailPriceCents;
  }
  if (input.wholesalePriceCents !== undefined) {
    if (input.wholesalePriceCents === null) next.wholesalePriceCents = null;
    else {
      assertCents(input.wholesalePriceCents, 'wholesalePriceCents');
      next.wholesalePriceCents = input.wholesalePriceCents;
    }
  }
  if (input.imageUrls !== undefined) next.imageUrls = parseImageUrls(input.imageUrls, options.isOwnUrl);
  if (input.active !== undefined) {
    if (typeof input.active !== 'boolean') throw new ValidationError('active must be a boolean');
    next.active = input.active;
  }
  return next;
}

/** Wholesale customers get the wholesale price when the product has one. */
export function unitPriceFor(
  product: Pick<Product, 'retailPriceCents' | 'wholesalePriceCents'>,
  kind: 'retail' | 'wholesale',
): number {
  return kind === 'wholesale' && product.wholesalePriceCents !== null
    ? product.wholesalePriceCents
    : product.retailPriceCents;
}
