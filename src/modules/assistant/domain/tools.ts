import { z } from 'zod';
import type { AgentTool } from './agent';

/**
 * Tools that come with another one instead of being a choice of their own: an agent that can search the catalog can also
 * send the products' photos. No new toggle, and existing agents get it.
 */
export const BUNDLED_TOOLS = { send_product_photos: 'search_catalog' } as const satisfies Record<string, AgentTool>;
export type BundledTool = keyof typeof BUNDLED_TOOLS;
/** What the model can call in a turn: the agent's tools plus the ones bundled with them. */
export type RuntimeTool = AgentTool | BundledTool;

/** Most products sent per call and photos per reply, so a customer is not flooded. */
export const MAX_PHOTO_PRODUCTS = 5;
export const MAX_PHOTOS_PER_REPLY = 20;

const cartItem = z.object({
  productId: z
    .string()
    .min(1)
    .max(200)
    .describe('The productId returned by search_catalog. A product name is accepted only when it matches exactly one published product.'),
  quantity: z.number().int().min(1).max(1000),
});

/** Arguments the model may pass. Everything else (store, customer, tenant) is bound by the platform, never by the model. */
export const toolArguments = {
  search_catalog: z.object({
    query: z.string().max(100).optional().describe('Words to look for in product names and brands'),
    limit: z.number().int().min(1).max(10).optional(),
  }),
  quote_cart: z.object({ items: z.array(cartItem).min(1).max(50) }),
  create_order: z.object({
    items: z.array(cartItem).min(1).max(50),
    customerName: z.string().max(100).optional().describe('Only if the customer told you their name'),
  }),
  get_order_status: z.object({}),
  request_custom_order: z.object({
    items: z
      .array(
        z.object({
          description: z.string().min(1).max(300),
          quantity: z.number().int().min(1).max(1000),
          notes: z.string().max(300).optional(),
        }),
      )
      .min(1)
      .max(20),
    notes: z.string().max(500).optional(),
  }),
  handoff_to_human: z.object({
    reason: z.string().max(300).describe('Why a person should take over'),
    summary: z.string().max(600).optional().describe('One to three sentences for the person who will take over: what the customer wants and what was already done or said'),
  }),
  send_product_photos: z.object({
    products: z
      .array(z.string().min(1).max(200))
      .min(1)
      .max(MAX_PHOTO_PRODUCTS)
      .describe('productIds returned by search_catalog (a product name is accepted when it matches exactly one product)'),
  }),
} satisfies Record<RuntimeTool, z.ZodType>;

const DESCRIPTIONS: Record<RuntimeTool, string> = {
  search_catalog:
    'Search the store catalog by product name or brand. Returns products with their productId, current price, brand and how many photos they have. Call it in every message before quoting, creating an order or sending photos: product ids are not kept between messages.',
  quote_cart: 'Compute the total of a list of catalog products and quantities without creating anything.',
  create_order:
    'Create an order for the current customer from catalog products and return the payment link. Call it only after the customer confirmed the items and quantities.',
  get_order_status: "Look up the current customer's most recent orders, their payment and shipping status and tracking codes.",
  request_custom_order:
    'Register a request (pedido avulso) for items that are not in the catalog; it creates the request for the store. Afterwards tell the customer, in the first person, to wait while you come back with the quote. Never promise a price or availability and never say the team will answer.',
  handoff_to_human: 'Transfer the conversation to a person (e.g. complaints, refunds, anything you cannot answer from tool data). Use it only when you really cannot help yourself. Always give a short summary of the situation for the person who takes over: what the customer wants and what has been done or said so far.',
  send_product_photos:
    'Send the photos of up to 5 catalog products to the customer on WhatsApp: every photo of each product, grouped by product, the first with the name and price as caption. They are delivered right after your reply, so write a short message to go with them and never paste image links.',
};

export interface ToolSpec {
  name: RuntimeTool;
  description: string;
  parameters: Record<string, unknown>;
}

/** The agent's tools plus the bundled ones whose base tool it has. */
export function runtimeTools(enabled: readonly AgentTool[]): RuntimeTool[] {
  const bundled = (Object.keys(BUNDLED_TOOLS) as BundledTool[]).filter((tool) => enabled.includes(BUNDLED_TOOLS[tool]));
  return [...enabled, ...bundled];
}

export function toolSpecs(enabled: readonly AgentTool[]): ToolSpec[] {
  return runtimeTools(enabled).map((name) => {
    const { $schema: _ignored, ...parameters } = z.toJSONSchema(toolArguments[name]) as Record<string, unknown>;
    return { name, description: DESCRIPTIONS[name], parameters };
  });
}

export function isRuntimeTool(name: string): name is RuntimeTool {
  return Object.hasOwn(toolArguments, name);
}
