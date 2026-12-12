import { z } from 'zod';
import { defineTool, type ToolDefinition } from '../../application/tool';
import type { McpUseCases } from '../../application/use-cases';
import { DEFAULT_PAGE, defined, pageOf, paging, searchField, uuidField } from './inputs';
import { presentProduct } from './presenters';

const priceCents = (what: string) => z.number().int().min(0).describe(`${what}, in centavos of BRL (R$ 19,90 = 1990).`);
const imageUrls = z.array(z.url().max(500)).max(8).describe('Up to 8 image URLs (https). Images uploaded to the platform storage are referenced by their public URL.');
const brand = z.string().trim().max(80).describe('Brand or manufacturer as buyers know it (e.g. "Dior"). Reuse the spelling from list_catalog_facets.');
const tags = z
  .array(z.string().trim().min(1).max(40))
  .max(20)
  .describe('Up to 20 labels (e.g. "masculino", "amadeirado"), stored lowercase, no commas. Reuse existing ones from list_catalog_facets.');

export function catalogTools(uc: McpUseCases): ToolDefinition[] {
  return [
    defineTool({
      name: 'list_products',
      title: 'List products',
      description:
        'Products of the company catalog, with prices in centavos of BRL. Filter by text (name, sku or brand), by brand, by tags (all must match), by status, or by the store they are published in (then each item also says whether it is visible there and at what price; brand and tag filters do not apply to that view). Paged: the answer says the total.',
      mode: 'read',
      permission: 'read',
      untrusted: false,
      input: z.strictObject({
        q: searchField('Search by product name, sku or brand.'),
        brand: z.string().trim().max(80).optional().describe('Only this brand (whole name, ignoring case and accents).'),
        tags: z.array(z.string().trim().min(1).max(40)).max(5).optional().describe('Only products with all of these tags.'),
        storeId: uuidField('Only products published in this store').optional(),
        status: z.enum(['active', 'inactive', 'all']).optional().describe('`active` (default: all) = sellable; `inactive` = deactivated, hidden from every store.'),
        ...paging,
      }),
      run: async ({ company }, input) => {
        const active = input.status === 'active' ? true : input.status === 'inactive' ? false : undefined;
        if (input.storeId) {
          const entries = await uc.listStoreProducts.execute(company.id, input.storeId);
          const needle = input.q?.toLowerCase();
          const matching = entries.filter((entry) => (active === undefined || entry.productActive === active) && (!needle || entry.name.toLowerCase().includes(needle) || entry.sku.toLowerCase().includes(needle)));
          const offset = input.offset ?? 0;
          const limit = input.limit ?? DEFAULT_PAGE;
          const items = matching.slice(offset, offset + limit).map((entry) => ({
            id: entry.productId,
            sku: entry.sku,
            name: entry.name,
            active: entry.productActive,
            store: { visible: entry.visible, priceCents: entry.priceCents, effectivePriceCents: entry.effectivePriceCents, position: entry.position },
          }));
          return pageOf({ items, total: matching.length }, input);
        }
        const page = await uc.listProducts.execute(company.id, { limit: input.limit, offset: input.offset, q: input.q, active, brand: input.brand, tag: input.tags });
        return pageOf({ items: page.items.map((product) => presentProduct(product, { full: false })), total: page.total }, input);
      },
    }),
    defineTool({
      name: 'list_catalog_facets',
      title: 'List brands and tags',
      description:
        'Brands and tags already used in the catalog, with how many products carry each one (most used first, inactive products included). Check it before setting a brand or tags so the same spelling is reused.',
      mode: 'read',
      permission: 'read',
      untrusted: false,
      input: z.strictObject({}),
      run: async ({ company }) => ({ ...(await uc.getCatalogFacets.execute(company.id)) }),
    }),
    defineTool({
      name: 'get_product',
      title: 'Get product',
      description: 'One product with its full description, prices and images.',
      mode: 'read',
      permission: 'read',
      untrusted: false,
      input: z.strictObject({ productId: uuidField('The product') }),
      run: async ({ company }, input) => ({ product: presentProduct(await uc.getProduct.execute(company.id, input.productId), { full: true }) }),
    }),
    defineTool({
      name: 'create_product',
      title: 'Create product',
      description:
        'Creates an active product in the catalog (it still has to be published in a store from the dashboard to be sold there). Without `sku` one is generated from the name (e.g. DIOR-SAUVAGE-EAU-7K3F); a given sku that already exists fails with `conflict`. Prices are integers in centavos of BRL.',
      mode: 'write',
      permission: 'catalog:write',
      untrusted: false,
      input: z.strictObject({
        sku: z.string().trim().min(1).max(64).optional().describe('Unique code of the product: letters, digits, dot, underscore, hyphen. Omit it to have one generated.'),
        name: z.string().trim().min(1).max(200).describe('Product name shown to buyers.'),
        description: z.string().max(5000).optional().describe('Description shown to buyers (plain text).'),
        brand: brand.optional(),
        tags: tags.optional(),
        retailPriceCents: priceCents('Retail price'),
        wholesalePriceCents: priceCents('Wholesale price (for wholesale customers)').nullable().optional().describe('Wholesale price in centavos of BRL (for wholesale customers), or null for none.'),
        imageUrls: imageUrls.optional(),
      }),
      run: async ({ company }, input) => ({ product: presentProduct(await uc.createProduct.execute(company.id, defined(input) as Parameters<typeof uc.createProduct.execute>[1]), { full: true }) }),
    }),
    defineTool({
      name: 'update_product',
      title: 'Update product',
      description:
        'Changes fields of a product; send only what changes (`null` clears the description, brand, tags, wholesale price or images). Past orders keep the names and prices they were placed with. To hide a product use set_product_active.',
      mode: 'write',
      permission: 'catalog:write',
      annotations: { idempotentHint: true },
      untrusted: false,
      input: z.strictObject({
        productId: uuidField('The product'),
        sku: z.string().trim().min(1).max(64).optional().describe('New sku.'),
        name: z.string().trim().min(1).max(200).optional().describe('New name.'),
        description: z.string().max(5000).nullable().optional().describe('New description, or null to clear it.'),
        brand: brand.nullable().optional().describe('New brand, or null to clear it.'),
        tags: tags.nullable().optional().describe('The complete new list of tags (replaces the old one), or null to clear.'),
        retailPriceCents: priceCents('New retail price').optional(),
        wholesalePriceCents: priceCents('New wholesale price').nullable().optional().describe('New wholesale price in centavos of BRL, or null to remove it.'),
        imageUrls: imageUrls.nullable().optional().describe('The complete new list of image URLs (replaces the old one), or null to clear.'),
      }),
      run: async ({ company }, { productId, ...changes }) => {
        const body = defined(changes);
        if (body.imageUrls === null) body.imageUrls = [];
        return { product: presentProduct(await uc.updateProduct.execute(company.id, productId, body), { full: true }) };
      },
    }),
    defineTool({
      name: 'set_product_active',
      title: 'Activate or deactivate product',
      description:
        'Deactivating hides the product from every store (products are never deleted: history and past orders stay intact); activating makes it sellable again. Either way it can be undone by calling this tool again.',
      mode: 'write',
      permission: 'catalog:write',
      annotations: { idempotentHint: true },
      untrusted: false,
      input: z.strictObject({ productId: uuidField('The product'), active: z.boolean().describe('`false` hides the product everywhere, `true` makes it sellable.') }),
      run: async ({ company }, input) => ({ product: presentProduct(await uc.updateProduct.execute(company.id, input.productId, { active: input.active }), { full: false }) }),
    }),
  ];
}
