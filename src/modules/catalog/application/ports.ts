import type { CatalogFacets, CatalogFilter, Product } from '../domain/product';

export interface ProductFilter extends CatalogFilter {
  limit: number;
  offset: number;
  /** Match on name, SKU or brand, ignoring case (and accents for name and brand). */
  search?: string;
  active?: boolean;
}

export type ProductCountFilter = Omit<ProductFilter, 'limit' | 'offset'>;

export interface ProductRepository {
  /** Throws ConflictError when the sku already exists for the tenant. */
  insert(product: Product): Promise<void>;
  /** Throws ConflictError when the new sku already exists for the tenant. */
  update(product: Product): Promise<void>;
  findById(id: string): Promise<Product | null>;
  list(filter: ProductFilter): Promise<Product[]>;
  /** Rows matching the filter (ignores paging). */
  count(filter: ProductCountFilter): Promise<number>;
  /** Brands and tags of the tenant's products (active and inactive). */
  facets(): Promise<CatalogFacets>;
}

export const PRODUCT_REPOSITORY = Symbol('ProductRepository');
