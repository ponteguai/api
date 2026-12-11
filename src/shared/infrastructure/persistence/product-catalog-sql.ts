import { and, arrayContains, ilike, or, sql, type SQL } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as schema from './schema';

const FACET_LIMIT = 200;

export interface ProductMatch {
  search?: string;
  /** Compared case-insensitively. */
  brand?: string;
  /** Every tag must be present. Tags are stored lowercase. */
  tags?: string[];
}

const escapeLike = (text: string) => text.replace(/[\\%_]/g, '\\$&');

/** Conditions on `products` shared by the dashboard catalog and the public storefront. */
export function productMatches({ search, brand, tags }: ProductMatch, options: { searchSku: boolean }): SQL | undefined {
  const like = search ? `%${escapeLike(search)}%` : undefined;
  return and(
    like
      ? or(
          ilike(schema.products.name, like),
          ilike(schema.products.brand, like),
          options.searchSku ? ilike(schema.products.sku, like) : undefined,
        )
      : undefined,
    brand ? sql`lower(${schema.products.brand}) = lower(${brand})` : undefined,
    tags && tags.length > 0 ? arrayContains(schema.products.tags, tags) : undefined,
  );
}

export interface FacetRows {
  brands: { name: string; productCount: number }[];
  tags: { name: string; productCount: number }[];
}

type Tx = Pick<NodePgDatabase<typeof schema>, 'execute'>;

/**
 * Brands (grouped case-insensitively, shown with one of their spellings) and tags of the products selected by `from`
 * (which must expose the products table as `p`) and `where`.
 */
export async function productFacets(tx: Tx, from: SQL, where: SQL): Promise<FacetRows> {
  const brands = await tx.execute(sql`
    select min(p.brand) as name, count(*)::int as "productCount"
    from ${from}
    where ${where} and p.brand is not null
    group by lower(p.brand)
    order by 2 desc, lower(min(p.brand))
    limit ${FACET_LIMIT}`);
  const tags = await tx.execute(sql`
    select t.tag as name, count(*)::int as "productCount"
    from ${from} cross join lateral unnest(p.tags) as t(tag)
    where ${where}
    group by t.tag
    order by 2 desc, 1
    limit ${FACET_LIMIT}`);
  return { brands: brands.rows as FacetRows['brands'], tags: tags.rows as FacetRows['tags'] };
}
