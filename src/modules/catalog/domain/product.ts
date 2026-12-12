import { ValidationError } from '../../../shared/domain/errors';
import { assertCents, optionalText, requireText } from '../../../shared/domain/validation';

export interface Product {
  id: string;
  tenantId: string;
  sku: string;
  name: string;
  description: string | null;
  /** Manufacturer or label (e.g. "Dior"), as typed by the owner; filters compare it case-insensitively. */
  brand: string | null;
  /** Free labels (e.g. "masculino", "amadeirado"): lowercase, unique, at most MAX_TAGS. */
  tags: string[];
  retailPriceCents: number;
  wholesalePriceCents: number | null;
  active: boolean;
  imageUrls: string[];
  createdAt: Date;
}

const SKU_RE = /^[A-Za-z0-9._-]{1,64}$/;
const MAX_IMAGES = 8;
export const MAX_BRAND_LENGTH = 80;
export const MAX_TAGS = 20;
export const MAX_TAG_LENGTH = 40;

export interface NewProductInput {
  id: string;
  tenantId: string;
  /** Optional when creating through CreateProduct: a blank SKU is generated from the name. */
  sku?: unknown;
  name: unknown;
  description?: unknown;
  brand?: unknown;
  tags?: unknown;
  retailPriceCents: unknown;
  wholesalePriceCents?: unknown;
  imageUrls?: unknown;
}

const collapseSpaces = (text: string) => text.replace(/\s+/g, ' ');

/** `null`/empty clears the brand. Inner whitespace is collapsed so "Yves  Saint Laurent" and "Yves Saint Laurent" match. */
export function parseBrand(value: unknown): string | null {
  const text = optionalText(value, 'brand', MAX_BRAND_LENGTH);
  return text === null ? null : collapseSpaces(text);
}

/** One tag as stored and filtered: trimmed, single spaces, lowercase (pt-BR). */
export function normalizeTag(value: unknown, field = 'tag'): string {
  const text = collapseSpaces(requireText(value, field, 1, MAX_TAG_LENGTH)).toLocaleLowerCase('pt-BR');
  if (text.includes(',')) throw new ValidationError(`${field} must not contain commas`);
  return text;
}

export function parseTags(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new ValidationError('tags must be a list');
  const tags = [...new Set(value.map((entry, index) => normalizeTag(entry, `tags[${index}]`)))];
  if (tags.length > MAX_TAGS) throw new ValidationError(`tags accepts at most ${MAX_TAGS} tags`);
  return tags;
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

/** No SKU given: the catalog generates one. */
export function isBlankSku(value: unknown): boolean {
  return value === undefined || value === null || (typeof value === 'string' && value.trim() === '');
}

const SKU_WORDS = 3;
const SKU_WORD_LENGTH = 10;

/**
 * A readable SKU from the product name plus a random suffix: "Dior Sauvage Eau de Toilette" -> "DIOR-SAUVAGE-EAU-7K3F".
 * Only letters, digits and hyphens, so it always passes the SKU rules; "PROD" when the name has no usable characters.
 */
export function generateSku(name: unknown, suffix: string): string {
  const words = (typeof name === 'string' ? name : '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean)
    .slice(0, SKU_WORDS)
    .map((word) => word.slice(0, SKU_WORD_LENGTH));
  return `${words.length > 0 ? words.join('-') : 'PROD'}-${suffix}`;
}

export function newProduct(input: NewProductInput, now: Date, options: ProductParseOptions = {}): Product {
  if (isBlankSku(input.sku)) throw new ValidationError('sku is required (generate one with generateSku)');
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
    brand: parseBrand(input.brand),
    tags: parseTags(input.tags),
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
  brand?: unknown;
  tags?: unknown;
  retailPriceCents?: unknown;
  wholesalePriceCents?: unknown;
  imageUrls?: unknown;
  active?: unknown;
}

/** Partial update: a missing field is kept; `null` clears the optional ones (description, brand, tags, wholesale price, images). */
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
  if (input.brand !== undefined) next.brand = parseBrand(input.brand);
  if (input.tags !== undefined) next.tags = parseTags(input.tags);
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

export const MAX_FILTER_TAGS = 5;

/** Narrows a product list: the brand matches ignoring case and accents, and every tag must be present (AND). */
export interface CatalogFilter {
  brand?: string;
  tags?: string[];
}

export function parseCatalogFilter(input: { brand?: unknown; tags?: unknown }): CatalogFilter {
  const filter: CatalogFilter = {};
  const brand = input.brand === undefined ? null : parseBrand(input.brand);
  if (brand) filter.brand = brand;
  if (input.tags !== undefined && input.tags !== null) {
    const list = Array.isArray(input.tags) ? input.tags : [input.tags];
    const tags = [...new Set(list.map((tag) => normalizeTag(tag)))];
    if (tags.length > MAX_FILTER_TAGS) throw new ValidationError(`filter by at most ${MAX_FILTER_TAGS} tags`);
    if (tags.length > 0) filter.tags = tags;
  }
  return filter;
}

/** Brands and tags in use, with how many products carry each one (most used first). */
export interface CatalogFacets {
  brands: { name: string; productCount: number }[];
  tags: { name: string; productCount: number }[];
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
