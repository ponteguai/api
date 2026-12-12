import { z } from 'zod';
import type { AgentTool } from './agent';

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
  handoff_to_human: z.object({ reason: z.string().max(300).describe('Why a person should take over') }),
} satisfies Record<AgentTool, z.ZodType>;

const DESCRIPTIONS: Record<AgentTool, string> = {
  search_catalog:
    'Search the store catalog by product name or brand. Returns products with their productId, current price, brand and a photo link (imageUrl). Call it in every message before quoting or creating an order: product ids are not kept between messages.',
  quote_cart: 'Compute the total of a list of catalog products and quantities without creating anything.',
  create_order:
    'Create an order for the current customer from catalog products and return the payment link. Call it only after the customer confirmed the items and quantities.',
  get_order_status: "Look up the current customer's most recent orders, their payment and shipping status and tracking codes.",
  request_custom_order:
    'Register a request for items that are not in the catalog. A team member will confirm availability and price; never promise either.',
  handoff_to_human: 'Transfer the conversation to a human team member (e.g. complaints, refunds, anything you cannot answer from tool data).',
};

export interface ToolSpec {
  name: AgentTool;
  description: string;
  parameters: Record<string, unknown>;
}

export function toolSpecs(enabled: readonly AgentTool[]): ToolSpec[] {
  return enabled.map((name) => {
    const { $schema: _ignored, ...parameters } = z.toJSONSchema(toolArguments[name]) as Record<string, unknown>;
    return { name, description: DESCRIPTIONS[name], parameters };
  });
}

export function isAgentTool(name: string): name is AgentTool {
  return name in toolArguments;
}
