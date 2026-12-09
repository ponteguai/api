import type { Product } from '../domain/product';

export interface ProductFilter {
  limit: number;
  offset: number;
  /** Case-insensitive match on name or SKU. */
  search?: string;
  active?: boolean;
}

export interface ProductRepository {
  /** Throws ConflictError when the sku already exists for the tenant. */
  insert(product: Product): Promise<void>;
  /** Throws ConflictError when the new sku already exists for the tenant. */
  update(product: Product): Promise<void>;
  findById(id: string): Promise<Product | null>;
  list(filter: ProductFilter): Promise<Product[]>;
  /** Rows matching search and active (ignores paging). */
  count(filter: Pick<ProductFilter, 'search' | 'active'>): Promise<number>;
}

export const PRODUCT_REPOSITORY = Symbol('ProductRepository');
