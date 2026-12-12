import { and, arrayContains, ilike, or, sql, type SQL } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as schema from './schema';

const FACET_LIMIT = 200;

export interface ProductMatch {
  search?: string;
  /** Compared ignoring case and accents. */
  brand?: string;
  /** Every tag must be present. Tags are stored lowercase. */
  tags?: string[];
}

const escapeLike = (text: string) => text.replace(/[\\%_]/g, '\\$&');

/**
 * Accented letters and what they fold to, for comparisons that ignore case and accents ("Lancôme" = "LANCOME"). Plain
 * `translate()`: no extension needed. Migration 0006 indexes `products.brand` with exactly this expression, so it is inlined
 * (not a parameter) for the planner to match it.
 */
export const ACCENTED = 'ÁÀÂÃÄÅáàâãäåÉÈÊËéèêëÍÌÎÏíìîïÓÒÔÕÖóòôõöÚÙÛÜúùûüÇçÑñÝýÿ';
export const UNACCENTED = 'AAAAAAaaaaaaEEEEeeeeIIIIiiiiOOOOOoooooUUUUuuuuCcNnYyy';
const FOLD_FROM = sql.raw(`'${ACCENTED}'`);
const FOLD_TO = sql.raw(`'${UNACCENTED}'`);

/** Lowercase without accents, in SQL. */
export const folded = (value: unknown): SQL => sql`lower(translate(${value}, ${FOLD_FROM}, ${FOLD_TO}))`;

/** The same folding in TypeScript (tests, and anything compared with what the SQL folded). */
export function foldText(text: string): string {
  let out = '';
  for (const char of text) {
    const index = ACCENTED.indexOf(char);
    out += index === -1 ? char : UNACCENTED[index]!;
  }
  return out.toLowerCase();
}

/** Conditions on `products` shared by the dashboard catalog and the public storefront. */
export function productMatches({ search, brand, tags }: ProductMatch, options: { searchSku: boolean }): SQL | undefined {
  const like = search ? `%${escapeLike(search)}%` : undefined;
  return and(
    like
      ? or(
          sql`${folded(schema.products.name)} like ${folded(like)}`,
          sql`${folded(schema.products.brand)} like ${folded(like)}`,
          options.searchSku ? ilike(schema.products.sku, like) : undefined,
        )
      : undefined,
    brand ? sql`${folded(schema.products.brand)} = ${folded(brand)}` : undefined,
    tags && tags.length > 0 ? arrayContains(schema.products.tags, tags) : undefined,
  );
}

export interface FacetRows {
  brands: { name: string; productCount: number }[];
  tags: { name: string; productCount: number }[];
}

type Tx = Pick<NodePgDatabase<typeof schema>, 'execute'>;

/**
 * Brands (grouped ignoring case and accents, shown with their most used spelling; on a tie the accented one, which sorts
 * last) and tags of the products selected by `from` (which must expose the products table as `p`) and `where`.
 */
export async function productFacets(tx: Tx, from: SQL, where: SQL): Promise<FacetRows> {
  const brands = await tx.execute(sql`
    select mode() within group (order by p.brand desc) as name, count(*)::int as "productCount"
    from ${from}
    where ${where} and p.brand is not null
    group by ${folded(sql`p.brand`)}
    order by 2 desc, 1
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
