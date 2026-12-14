import { z } from 'zod';
import { THEME_OPTIONS, themeSchema } from '../../../design/domain/theme';
import { defineTool, type ToolDefinition } from '../../application/tool';
import type { McpToolsConfig, McpUseCases } from '../../application/use-cases';
import { defined, uuidField } from './inputs';
import { presentStore } from './presenters';

const storeId = uuidField('The store');

function previewUrl(config: McpToolsConfig, slug: string, token: string): string | null {
  const domain = config.platformDomain;
  if (!domain) return null;
  const local = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(domain);
  return `${local ? 'http' : 'https'}://${domain}/${slug}?preview=${encodeURIComponent(token)}`;
}

export function storeTools(uc: McpUseCases, config: McpToolsConfig): ToolDefinition[] {
  return [
    defineTool({
      name: 'list_stores',
      title: 'List stores',
      description: 'The stores of the company (name, slug, status, paymentsMode). A company can have several; most tools take a store id from here. `paymentsMode` is `test` when the store\'s payment gateway uses a sandbox key (its orders are test orders: no real money, not counted as revenue), `live`, or `none` without gateway credentials.',
      mode: 'read',
      permission: 'read',
      untrusted: false,
      input: z.strictObject({}),
      run: async ({ company }) => {
        const stores = await uc.listStores.execute(company.id);
        return { stores: stores.map((store) => ({ id: store.id, name: store.name, slug: store.slug, status: store.status, paymentsMode: store.paymentsMode })), total: stores.length };
      },
    }),
    defineTool({
      name: 'get_store',
      title: 'Get store',
      description: 'One store with its public profile (description, logo, brand color, contact), `paymentsMode` (`test` / `live` / `none`: whether its orders are test orders), buyer-notification switches and the origins allowed to call its public API.',
      mode: 'read',
      permission: 'read',
      untrusted: false,
      input: z.strictObject({ storeId }),
      run: async ({ company }, input) => ({ store: presentStore(await uc.getStore.execute(company.id, input.storeId)) }),
    }),
    defineTool({
      name: 'update_store_settings',
      title: 'Update store settings',
      description:
        'Updates a store\'s public profile and settings: name, description, logo, brand color, public contact e-mail/phone, the buyer-notification switches, `externalFrontendUrl` (the store\'s own frontend) and `allowedOrigins`. Send only what changes; `null` clears optional text fields. It cannot change the store status, slug or domains. Contact e-mail and phone are shown to buyers (the e-mail is the Reply-To of the e-mails they receive); `externalFrontendUrl` and `allowedOrigins` let pages hosted on those https origins call the store\'s public API from a browser.',
      mode: 'write',
      permission: 'stores:manage',
      annotations: { idempotentHint: true },
      untrusted: false,
      input: z.strictObject({
        storeId,
        name: z.string().trim().min(2).max(120).optional().describe('Store name (2-120 characters).'),
        description: z.string().max(500).nullable().optional().describe('Public description (up to 500 characters), or null to clear it.'),
        logoUrl: z.string().max(500).nullable().optional().describe('Logo URL (https, or an image uploaded to the platform storage by this company), or null to clear it.'),
        primaryColor: z.string().max(7).nullable().optional().describe('Brand color as #rrggbb, or null to clear it.'),
        contactEmail: z.string().max(200).nullable().optional().describe('Public contact e-mail (also the Reply-To of buyer e-mails), or null to clear it.'),
        contactPhone: z.string().max(30).nullable().optional().describe('Public contact phone (8-30 digits, optional +), or null to clear it.'),
        notifyBuyersOnShipment: z.boolean().optional().describe('E-mail the buyer when a shipment ships, is delivered or has a problem.'),
        notifyBuyersOnRefund: z.boolean().optional().describe('E-mail the buyer when a refund of their order succeeds.'),
        notifyBuyersWhatsappOnOrder: z.boolean().optional().describe('WhatsApp the buyer when their order is received (needs a phone on the order and a connected channel of the store).'),
        notifyBuyersWhatsappOnShipment: z.boolean().optional().describe('WhatsApp the buyer when a shipment ships, is delivered or has a problem.'),
        notifyBuyersWhatsappOnRefund: z.boolean().optional().describe('WhatsApp the buyer when a refund of their order succeeds.'),
        notifyBuyersWhatsappOnUnpaid: z.boolean().optional().describe('WhatsApp the buyer a reminder while an order with a valid payment link stays unpaid.'),
        handoffAlertPhone: z.string().max(30).nullable().optional().describe('Staff number that gets a WhatsApp message when the agent hands a conversation over to a person, or null to clear it.'),
        externalFrontendUrl: z.string().max(200).nullable().optional().describe('Address of the store\'s own frontend (https origin, e.g. https://shop.example.com), or null to let the platform serve the store. A store with one cannot have custom domains (it is refused while domains exist). It may call the public API from a browser, and buyer e-mails link to it.'),
        allowedOrigins: z.array(z.string().max(200)).max(3).optional().describe('The complete list (replaces the old one, max 3) of extra https origins that are also allowed to call the public API. Needs an `externalFrontendUrl`. localhost is always allowed.'),
      }),
      run: async ({ company }, { storeId: id, ...changes }) => ({ store: presentStore(await uc.updateStore.execute(company.id, id, defined(changes))) }),
    }),
    defineTool({
      name: 'get_theme',
      title: 'Get store design',
      description: 'The store\'s saved design (colors, fonts, layout, hero texts, sections) or null when it uses the default look, plus the allowed values of each option.',
      mode: 'read',
      permission: 'read',
      untrusted: false,
      input: z.strictObject({ storeId }),
      run: async ({ company }, input) => {
        const { theme } = await uc.getTheme.execute(company.id, input.storeId);
        return { theme, options: THEME_OPTIONS };
      },
    }),
    defineTool({
      name: 'update_theme',
      title: 'Publish store design',
      description:
        'Publishes a design for the store\'s storefront: structured data only (palette, font pair, radius, density, layout styles, hero texts, sections, benefits), validated strictly: unknown fields, values outside the allowed lists (see get_theme `options`) and markup in texts are rejected, and text colors that would be unreadable are corrected automatically. It REPLACES the current design, which is not kept: read it with get_theme first if you may need it back, and use preview_theme to look before publishing. Pass `theme: null` to remove the custom design and go back to the default look.',
      mode: 'write',
      permission: 'stores:manage',
      annotations: { destructiveHint: true, idempotentHint: true },
      untrusted: false,
      input: z.strictObject({ storeId, theme: themeSchema.nullable().describe('The complete design, or null to restore the default look.') }),
      run: async ({ company }, input) => {
        const saved = await uc.saveTheme.execute(company.id, input.storeId, input.theme);
        return { theme: saved.theme, published: saved.theme !== null };
      },
    }),
    defineTool({
      name: 'preview_theme',
      title: 'Preview store design',
      description:
        'Signs a short-lived (30 minutes) link that shows an UNSAVED design on the real storefront, so the user can look before publishing. Nothing is saved. The link is meant to be opened by the user: do not post it elsewhere. Returns `previewUrl`, or null when the platform domain is not configured (then use `slug` and `token`: open `<storefront>/<slug>?preview=<token>`).',
      mode: 'read',
      permission: 'stores:manage',
      annotations: { idempotentHint: true },
      untrusted: false,
      input: z.strictObject({ storeId, theme: themeSchema.describe('The complete design to preview.') }),
      run: async ({ company }, input) => {
        const preview = await uc.previewTheme.execute(company.id, input.storeId, input.theme);
        const url = previewUrl(config, preview.slug, preview.token);
        // The signed token is only handed out when there is no ready-made link to open
        return { previewUrl: url, slug: preview.slug, expiresAt: preview.expiresAt, ...(url ? {} : { token: preview.token }), theme: preview.theme };
      },
    }),
  ];
}
