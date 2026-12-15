import { THEME_OPTIONS } from '../../design/domain/theme';

type Json = Record<string, unknown>;

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const errorResponse = (description: string) => ({ description, content: { 'application/json': { schema: ref('Error') } } });
const json = (schema: Json) => ({ 'application/json': { schema } });
const slugParameter = { $ref: '#/components/parameters/slug' };
const tokenParameter = { $ref: '#/components/parameters/token' };
const EXTERNAL_FRONTEND = {
  type: ['string', 'null'],
  format: 'uri',
  description: 'The store has its own frontend (its first allowed origin). Do not render the store: show a notice with a link to this address instead. Null: the store is served by the storefront.',
};

/**
 * OpenAPI description of the public storefront API: the contract a store's own frontend (or an AI tool generating
 * one) builds against. Kept next to the controllers; a test fails when a public route is missing from here.
 */
export function buildPublicOpenApi(serverUrl: string | null): Json {
  return {
    openapi: '3.1.0',
    info: {
      title: 'Storefront public API',
      version: '1.0.0',
      description: [
        'Everything a store frontend needs: catalog, cart quote, checkout and order tracking. No authentication.',
        '',
        '- Money is always an integer in **centavos of BRL** (`priceCents: 12990` is R$ 129,90).',
        '- A store is addressed by its **slug** (`/v1/public/stores/{slug}/...`). The prices come from the store catalog: the client only chooses products and quantities, so a tampered cart cannot change a price.',
        '- The API is versioned in the path (`/v1`). Breaking changes will ship under a new prefix.',
        '- Browsers may call this API from the store domain (the store\'s custom domain or the platform domain) and from `localhost` while developing.',
        '- Rate limits per client IP: 120 requests/minute for reads, 10/minute for checkout and payment links (`429` with `Retry-After`).',
        '- Checkout returns an order `token` **once**. It is the buyer\'s only access to the order: keep it in the browser (e.g. localStorage) and build the tracking link from it. Never log it or put it in analytics.',
        '- Errors have the shape `{ "error": { "code": string, "message": string } }`.',
        '- **Test mode**: when the store\'s payment gateway uses a sandbox key, the store profile has `testMode: true`; orders placed then are test orders (`isTest: true` on the checkout response and on the tracking page), no real payment happens and the buyer e-mails are marked `[TESTE]`. Show it clearly to the user.',
        '- **Online payment or arranged by the store**: the store profile has `onlinePayments`. When true, checkout returns a payment link: label the button "Pagar" and send the buyer to `checkoutUrl`. When false the store has no payment gateway: label the button "Fazer pedido" and, after checkout, show that the order is under review and the store will get in touch to arrange the payment (`paymentIssue` is `not_available`, the order stays `pending_payment`); never offer a payment link then. The checkout response and the tracking page carry the same flag.',
      ].join('\n'),
    },
    ...(serverUrl ? { servers: [{ url: serverUrl }] } : {}),
    tags: [
      { name: 'Store', description: 'Which store a host or slug belongs to' },
      { name: 'Catalog', description: 'Published products and prices' },
      { name: 'Cart and checkout', description: 'Quote a cart and place an order' },
      { name: 'Orders', description: 'Follow an order with the token returned at checkout' },
      { name: 'Reviews', description: 'The buyer rates an order after it was delivered' },
    ],
    paths: {
      '/v1/public/resolve': {
        get: {
          operationId: 'resolveStore',
          tags: ['Store'],
          summary: 'Find the store behind a slug or host',
          description:
            'Pass `slug` for `<platform>/<slug>` addressing, or `host` (the visitor\'s Host header) for custom domains. Hosts under the platform domain (`<anything>.<platform>`) are not stores and answer 404. When the slug is a former one, `redirectToSlug` holds the current slug. A store with its own frontend (`externalFrontendUrl` is set) has no custom domain: a host lookup answers 404 and storefronts must not render the store, only point visitors to that address. only on the `host` and `slug` query parameters, so any cache keyed on the full URL is safe. Advisory cache headers for CDNs: found `Cache-Control: public, max-age=0, s-maxage=30, stale-while-revalidate=30`, not found `max-age=0, s-maxage=10`.',
          parameters: [
            { name: 'slug', in: 'query', schema: { type: 'string', maxLength: 100 } },
            { name: 'host', in: 'query', schema: { type: 'string', maxLength: 300 } },
          ],
          responses: { '200': { description: 'The store', content: json(ref('Storefront')) }, '404': errorResponse('No active store'), '429': errorResponse('Too many requests') },
        },
      },
      '/v1/public/stores/{slug}': {
        get: {
          operationId: 'getStore',
          tags: ['Store'],
          summary: 'Public profile of a store',
          description: 'Name, description, logo, brand color and contact, for the page header and footer. Cacheable for 60 seconds. When the slug is a former one, `redirectToSlug` holds the current slug.',
          parameters: [slugParameter],
          responses: { '200': { description: 'The store profile', content: json(ref('StoreProfile')) }, '404': errorResponse('Unknown or inactive store'), '429': errorResponse('Too many requests') },
        },
      },
      '/v1/public/stores/{slug}/theme-preview': {
        get: {
          operationId: 'getThemePreview',
          tags: ['Store'],
          summary: 'Resolve a design preview token',
          description:
            'For storefronts: when a page is opened with `?preview=<token>` (a link the store owner generated in the dashboard to see an unsaved design), this returns the theme the token carries. Tokens are signed, short-lived and valid for one store. Never cached.',
          parameters: [slugParameter, { name: 'token', in: 'query', required: true, schema: { type: 'string', maxLength: 12000 } }],
          responses: {
            '200': { description: 'The previewed theme', content: json({ type: 'object', required: ['theme'], properties: { theme: ref('StoreTheme') } }) },
            '401': errorResponse('Invalid or expired token'),
            '404': errorResponse('Unknown or inactive store'),
            '429': errorResponse('Too many requests'),
          },
        },
      },
      '/v1/public/stores/{slug}/products': {
        get: {
          operationId: 'listProducts',
          tags: ['Catalog'],
          summary: 'List the published products',
          description: 'Only visible products, priced for this store. Responses are cacheable for 30 seconds. The body is a plain array; the number of products that match the filters (ignoring `limit` and `offset`) is in the `X-Total-Count` header, which browsers on allowed origins can read. `GET /v1/public/stores/{slug}/facets` lists the brands and tags to filter by.',
          parameters: [
            slugParameter,
            { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100, default: 24 } },
            { name: 'offset', in: 'query', schema: { type: 'integer', minimum: 0, default: 0 } },
            { name: 'q', in: 'query', description: 'Search by product name or brand (ignoring case and accents, part of the text)', schema: { type: 'string', maxLength: 100 } },
            { name: 'brand', in: 'query', description: 'Only this brand (whole name, ignoring case and accents), e.g. `Dior` or `lancome` for Lancôme', schema: { type: 'string', maxLength: 80 } },
            {
              name: 'tag',
              in: 'query',
              description: 'Only products with this tag (case-insensitive). Repeat it to require several tags: `?tag=masculino&tag=amadeirado`.',
              schema: { type: 'array', maxItems: 5, items: { type: 'string', maxLength: 40 } },
              style: 'form',
              explode: true,
            },
          ],
          responses: {
            '200': {
              description: 'Products',
              headers: { 'X-Total-Count': { description: 'Published products matching the search and filters, ignoring paging', schema: { type: 'integer', minimum: 0 } } },
              content: json({ type: 'array', items: ref('Product') }),
            },
            '400': errorResponse('Invalid filter (for example more than 5 tags)'),
            '404': errorResponse('Unknown store'),
            '429': errorResponse('Too many requests'),
          },
        },
      },
      '/v1/public/stores/{slug}/facets': {
        get: {
          operationId: 'listFacets',
          tags: ['Catalog'],
          summary: 'Brands and tags of the published products',
          description: 'Every brand and tag used by the store\'s published products, with how many products carry each one, most used first (at most 200 of each). Use them to build brand pages and filters; pass a `name` back as `brand` or `tag` to `listProducts`. Cacheable for 60 seconds.',
          parameters: [slugParameter],
          responses: { '200': { description: 'Brands and tags', content: json(ref('Facets')) }, '404': errorResponse('Unknown store'), '429': errorResponse('Too many requests') },
        },
      },
      '/v1/public/stores/{slug}/products/{productId}': {
        get: {
          operationId: 'getProduct',
          tags: ['Catalog'],
          summary: 'Get one published product',
          parameters: [slugParameter, { name: 'productId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
          responses: { '200': { description: 'The product', content: json(ref('Product')) }, '404': errorResponse('Unknown store or product'), '429': errorResponse('Too many requests') },
        },
      },
      '/v1/public/postal-codes/{postalCode}': {
        get: {
          operationId: 'lookupPostalCode',
          tags: ['Cart and checkout'],
          summary: 'Look up a CEP to prefill an address',
          description:
            'Street, neighborhood, city and state of a Brazilian postal code (CEP), to fill the address form as soon as the buyer types the 8 digits; the buyer still types the number and can edit every field. `street` and `neighborhood` are null for CEPs that cover a whole city. Not tied to a store. 404 when the CEP does not exist, 503 when the CEP databases cannot be reached: in both cases just leave the form for manual input. Cacheable for a day.',
          parameters: [{ name: 'postalCode', in: 'path', required: true, description: '8 digits, with or without a hyphen', schema: { type: 'string', pattern: '^\\d{5}-?\\d{3}$' } }],
          responses: {
            '200': { description: 'The address of the CEP', content: json(ref('PostalCodeAddress')) },
            '400': errorResponse('Not a CEP (8 digits)'),
            '404': errorResponse('Unknown CEP'),
            '429': errorResponse('Too many requests'),
            '503': errorResponse('The CEP databases are unavailable'),
          },
        },
      },
      '/v1/public/stores/{slug}/quote': {
        post: {
          operationId: 'quoteCart',
          tags: ['Cart and checkout'],
          summary: 'Price a cart',
          description: 'Has no side effects. Repeated products are merged. Up to 50 lines and 1000 units per product.',
          parameters: [slugParameter],
          requestBody: { required: true, content: json(ref('QuoteRequest')) },
          responses: {
            '200': { description: 'The priced cart', content: json(ref('Quote')) },
            '400': errorResponse('Empty cart, invalid quantity, or a product that is not available in this store'),
            '404': errorResponse('Unknown store'),
            '429': errorResponse('Too many requests'),
          },
        },
      },
      '/v1/public/stores/{slug}/checkout': {
        post: {
          operationId: 'checkout',
          tags: ['Cart and checkout'],
          summary: 'Place an order',
          description:
            'Creates the order and, when the store accepts online payment, a payment link: send the buyer to `checkoutUrl`. Send an `Idempotency-Key` (a fresh UUID per attempt of the same cart) so a retried request returns the same order instead of creating another one. Provide a phone or an e-mail.',
          parameters: [slugParameter, { name: 'Idempotency-Key', in: 'header', schema: { type: 'string', minLength: 8, maxLength: 100 } }],
          requestBody: { required: true, content: json(ref('CheckoutRequest')) },
          responses: {
            '201': { description: 'Order placed', content: json(ref('CheckoutResult')) },
            '400': errorResponse('Invalid cart, customer or address'),
            '404': errorResponse('Unknown store'),
            '429': errorResponse('Too many requests'),
          },
        },
      },
      '/v1/public/orders/{token}': {
        get: {
          operationId: 'getOrder',
          tags: ['Orders'],
          summary: 'Follow an order',
          description: 'Status, items, shipments with tracking codes and the payment link while payment is pending. Never cached.',
          parameters: [tokenParameter],
          responses: { '200': { description: 'The order', content: json(ref('PublicOrder')) }, '404': errorResponse('Unknown token'), '429': errorResponse('Too many requests') },
        },
      },
      '/v1/public/orders/{token}/payment-link': {
        post: {
          operationId: 'createPaymentLink',
          tags: ['Orders'],
          summary: 'Get (or renew) the payment link of an order',
          description: 'For orders still waiting for payment, e.g. when checkout returned `paymentIssue` or the link expired.',
          parameters: [tokenParameter],
          requestBody: { required: false, content: json(ref('PaymentLinkRequest')) },
          responses: {
            '200': { description: 'The link', content: json({ type: 'object', required: ['checkoutUrl'], properties: { checkoutUrl: { type: ['string', 'null'], format: 'uri' } } }) },
            '404': errorResponse('Unknown token'),
            '422': errorResponse('The order is not waiting for payment, or the store has no payment gateway configured'),
            '429': errorResponse('Too many requests'),
            '502': errorResponse('The payment provider is unavailable: try again later'),
          },
        },
      },
      '/v1/public/orders/{token}/review': {
        get: {
          operationId: 'getOrderReview',
          tags: ['Reviews'],
          summary: 'The review page of an order, from its tracking token',
          description: 'Who the buyer rates, whether the order can be rated yet (`canReview`: something was delivered) and what they already said. Use it on the tracking page. Never cached.',
          parameters: [tokenParameter],
          responses: { '200': { description: 'The review form', content: json(ref('ReviewForm')) }, '404': errorResponse('Unknown token'), '429': errorResponse('Too many requests') },
        },
        post: {
          operationId: 'rateOrder',
          tags: ['Reviews'],
          summary: 'Rate an order, from its tracking token',
          description: 'One review per order: rating again replaces what the buyer said. Only after the order was delivered. Returns the updated form.',
          parameters: [tokenParameter],
          requestBody: { required: true, content: json(ref('ReviewRequest')) },
          responses: {
            '200': { description: 'Saved', content: json(ref('ReviewForm')) },
            '400': errorResponse('The rating is not a whole number from 1 to 5, or the comment is too long'),
            '404': errorResponse('Unknown token'),
            '422': errorResponse('The order has not been delivered yet'),
            '429': errorResponse('Too many requests'),
          },
        },
      },
      '/v1/public/reviews/{code}': {
        get: {
          operationId: 'getReviewByCode',
          tags: ['Reviews'],
          summary: 'The review page behind a review link',
          description: 'The store sends buyers a link to `<store address>/avaliar/<code>` by e-mail and WhatsApp after delivery. Build that page: it needs no order token. Never cached.',
          parameters: [{ $ref: '#/components/parameters/reviewCode' }],
          responses: { '200': { description: 'The review form', content: json(ref('ReviewForm')) }, '404': errorResponse('Unknown or tampered code'), '429': errorResponse('Too many requests') },
        },
        post: {
          operationId: 'rateByCode',
          tags: ['Reviews'],
          summary: 'Rate an order from a review link',
          description: 'Same as `rateOrder`, for the code of a review link.',
          parameters: [{ $ref: '#/components/parameters/reviewCode' }],
          requestBody: { required: true, content: json(ref('ReviewRequest')) },
          responses: {
            '200': { description: 'Saved', content: json(ref('ReviewForm')) },
            '400': errorResponse('The rating is not a whole number from 1 to 5, or the comment is too long'),
            '404': errorResponse('Unknown or tampered code'),
            '422': errorResponse('The order has not been delivered yet'),
            '429': errorResponse('Too many requests'),
          },
        },
      },
    },
    components: {
      parameters: {
        reviewCode: { name: 'code', in: 'path', required: true, description: 'The code of a review link: the order id, a dot and a signature', schema: { type: 'string', maxLength: 80 } },
        slug: { name: 'slug', in: 'path', required: true, description: 'The store slug', schema: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$' } },
        token: { name: 'token', in: 'path', required: true, description: 'Order access token returned by checkout (43 URL-safe characters)', schema: { type: 'string', minLength: 43, maxLength: 43 } },
      },
      schemas: {
        Error: {
          type: 'object',
          required: ['error'],
          properties: {
            error: {
              type: 'object',
              required: ['code', 'message'],
              properties: {
                code: { type: 'string', enum: ['validation_error', 'not_found', 'business_rule_violation', 'gateway_error', 'http_error', 'internal_error'] },
                message: { type: 'string' },
              },
            },
          },
        },
        Storefront: {
          type: 'object',
          required: ['slug', 'name', 'mode', 'customDomain', 'redirectToSlug', 'externalFrontendUrl'],
          properties: {
            slug: { type: 'string' },
            name: { type: 'string' },
            mode: { type: 'string', enum: ['custom_domain', 'path'] },
            customDomain: { type: ['string', 'null'], description: 'The canonical address when the store has its own domain' },
            redirectToSlug: { type: ['string', 'null'] },
            externalFrontendUrl: EXTERNAL_FRONTEND,
          },
        },
        PublicBanner: {
          type: 'object',
          description: 'A home-page banner. Draw `imageUrl` (wide screens) or `mobileImageUrl` (phones, when not null) as a cover image. With a `title`, draw the text and the button over it (`tone` says whether the picture is dark or light, `position` the side for the text); without text the picture already carries it and the whole banner is the link, named by `alt`. A banner with a `link` and no `ctaLabel` is a link as a whole.',
          required: ['id', 'imageUrl', 'mobileImageUrl', 'alt', 'title', 'text', 'ctaLabel', 'link', 'tone', 'position'],
          properties: {
            id: { type: 'string' },
            imageUrl: { type: 'string', format: 'uri', description: 'About 1920 px wide' },
            mobileImageUrl: { type: ['string', 'null'], format: 'uri', description: 'About 4:5; null: use imageUrl' },
            alt: { type: 'string' },
            title: { type: ['string', 'null'] },
            text: { type: ['string', 'null'] },
            ctaLabel: { type: ['string', 'null'], description: 'Button label; only with a link' },
            link: { type: ['string', 'null'], description: 'An https address (open in a new tab) or an internal page of the store, a path such as `/perfumes`. Null: not clickable' },
            tone: { type: 'string', enum: ['dark', 'light'], description: 'dark: light text over a dark picture; light: dark text over a light picture' },
            position: { type: 'string', enum: ['left', 'right'], description: 'The side the text sits on, on wide screens' },
          },
        },
        StoreProfile: {
          type: 'object',
          required: ['slug', 'name', 'description', 'logoUrl', 'primaryColor', 'contactEmail', 'contactPhone', 'customDomain', 'redirectToSlug', 'externalFrontendUrl', 'theme', 'banners', 'testMode', 'onlinePayments'],
          properties: {
            slug: { type: 'string' },
            name: { type: 'string' },
            description: { type: ['string', 'null'] },
            logoUrl: { type: ['string', 'null'], format: 'uri' },
            primaryColor: { type: ['string', 'null'], pattern: '^#[0-9a-f]{6}$', description: 'Brand color, e.g. #1a2b3c' },
            contactEmail: { type: ['string', 'null'], format: 'email' },
            contactPhone: { type: ['string', 'null'] },
            customDomain: { type: ['string', 'null'] },
            redirectToSlug: { type: ['string', 'null'] },
            externalFrontendUrl: EXTERNAL_FRONTEND,
            theme: { oneOf: [ref('StoreTheme'), { type: 'null' }], description: 'The design chosen by the owner; null means use the default look' },
            banners: {
              type: 'array',
              items: ref('PublicBanner'),
              description: 'Banners of the home page, in display order: only those switched on and inside their schedule right now (usually zero to six). Show them before the products, e.g. as a carousel. Cached answers can lag a schedule change by the cache lifetime.',
            },
            testMode: { type: 'boolean', description: 'The store\'s payment gateway uses a sandbox key: every order placed now is a TEST order and no real payment happens. Show a visible "test mode" notice (e.g. a banner and on the checkout button).' },
            onlinePayments: { type: 'boolean', description: 'The store has a payment gateway: label the checkout button "Pagar" and send the buyer to the payment link. False: label it "Fazer pedido"; after checkout say the order is under review and the store will get in touch to arrange the payment.' },
          },
        },
        StoreTheme: {
          type: 'object',
          description: 'Design tokens and presets. All texts are plain text. Text colors are guaranteed readable (WCAG AA).',
          required: ['version', 'palette', 'fontPair', 'radius', 'density', 'layout', 'hero', 'sections', 'about', 'benefits'],
          properties: {
            version: { type: 'integer', enum: [1] },
            palette: {
              type: 'object',
              required: ['primary', 'accent', 'background', 'surface', 'text', 'muted'],
              properties: Object.fromEntries(
                ['primary', 'accent', 'background', 'surface', 'text', 'muted'].map((key) => [key, { type: ['string', 'null'], pattern: '^#[0-9a-f]{6}$' }]),
              ),
            },
            fontPair: { type: 'string', enum: [...THEME_OPTIONS.fontPair], description: 'System font stacks: modern-sans, classic-serif, humanist, rounded, elegant, tech' },
            radius: { type: 'string', enum: [...THEME_OPTIONS.radius] },
            density: { type: 'string', enum: [...THEME_OPTIONS.density] },
            layout: {
              type: 'object',
              required: ['header', 'hero', 'grid', 'card', 'footer'],
              properties: {
                header: { type: 'string', enum: [...THEME_OPTIONS.header] },
                hero: { type: 'string', enum: [...THEME_OPTIONS.hero] },
                grid: { type: 'string', enum: [...THEME_OPTIONS.grid] },
                card: { type: 'string', enum: [...THEME_OPTIONS.card] },
                footer: { type: 'string', enum: [...THEME_OPTIONS.footer] },
              },
            },
            hero: {
              type: 'object',
              required: ['headline', 'subheadline', 'ctaLabel'],
              properties: { headline: { type: 'string', maxLength: 80 }, subheadline: { type: ['string', 'null'], maxLength: 160 }, ctaLabel: { type: 'string', maxLength: 24 } },
            },
            sections: { type: 'array', items: { type: 'string', enum: [...THEME_OPTIONS.sections] }, description: 'Home sections below the hero, in order' },
            about: { type: ['string', 'null'], maxLength: 500 },
            benefits: { type: 'array', maxItems: 4, items: { type: 'object', required: ['title', 'text'], properties: { title: { type: 'string', maxLength: 30 }, text: { type: 'string', maxLength: 80 } } } },
          },
        },
        Product: {
          type: 'object',
          required: ['id', 'sku', 'name', 'description', 'brand', 'tags', 'imageUrls', 'priceCents', 'currency'],
          properties: {
            id: { type: 'string', format: 'uuid' },
            sku: { type: 'string' },
            name: { type: 'string' },
            description: { type: ['string', 'null'] },
            brand: { type: ['string', 'null'], maxLength: 80, description: 'Brand or manufacturer, as written by the store owner; null when not set' },
            tags: { type: 'array', maxItems: 20, items: { type: 'string', maxLength: 40 }, description: 'Lowercase labels set by the store owner (e.g. `masculino`), possibly empty' },
            imageUrls: { type: 'array', items: { type: 'string', format: 'uri' } },
            priceCents: { type: 'integer', description: 'Unit price in centavos' },
            currency: { type: 'string', enum: ['BRL'] },
          },
        },
        Facets: {
          type: 'object',
          required: ['brands', 'tags'],
          properties: {
            brands: { type: 'array', items: ref('FacetCount'), description: 'Brands of the published products (grouped ignoring case and accents, shown with the most used spelling)' },
            tags: { type: 'array', items: ref('FacetCount'), description: 'Tags of the published products' },
          },
        },
        FacetCount: {
          type: 'object',
          required: ['name', 'productCount'],
          properties: { name: { type: 'string' }, productCount: { type: 'integer', minimum: 1 } },
        },
        PostalCodeAddress: {
          type: 'object',
          required: ['postalCode', 'street', 'neighborhood', 'city', 'state'],
          properties: {
            postalCode: { type: 'string', pattern: '^\\d{5}-\\d{3}$', description: 'CEP formatted as 00000-000' },
            street: { type: ['string', 'null'], description: 'Null when the CEP covers a whole city' },
            neighborhood: { type: ['string', 'null'] },
            city: { type: 'string' },
            state: { type: 'string', pattern: '^[A-Z]{2}$', description: 'UF, e.g. PR' },
          },
        },
        CartItem: {
          type: 'object',
          required: ['productId', 'quantity'],
          additionalProperties: false,
          properties: { productId: { type: 'string', format: 'uuid' }, quantity: { type: 'integer', minimum: 1, maximum: 1000 } },
        },
        QuoteRequest: {
          type: 'object',
          required: ['items'],
          additionalProperties: false,
          properties: { items: { type: 'array', minItems: 1, maxItems: 50, items: ref('CartItem') } },
        },
        Quote: {
          type: 'object',
          required: ['lines', 'totalCents', 'currency'],
          properties: {
            lines: {
              type: 'array',
              items: {
                type: 'object',
                required: ['productId', 'name', 'quantity', 'unitPriceCents', 'lineTotalCents'],
                properties: {
                  productId: { type: 'string', format: 'uuid' },
                  name: { type: 'string' },
                  quantity: { type: 'integer' },
                  unitPriceCents: { type: 'integer' },
                  lineTotalCents: { type: 'integer' },
                },
              },
            },
            totalCents: { type: 'integer' },
            currency: { type: 'string', enum: ['BRL'] },
          },
        },
        CheckoutRequest: {
          type: 'object',
          required: ['items', 'customer'],
          additionalProperties: false,
          properties: {
            items: { type: 'array', minItems: 1, maxItems: 50, items: ref('CartItem') },
            customer: {
              type: 'object',
              required: ['name'],
              additionalProperties: false,
              description: 'At least one of `email` or `phone` is required',
              properties: { name: { type: 'string' }, email: { type: 'string', format: 'email' }, phone: { type: 'string', description: 'With country code, e.g. +55 45 99999-0000' } },
            },
            notes: { type: 'string', maxLength: 1000 },
            shippingAddress: { ...ref('ShippingAddress'), description: 'Optional. Where the goods go (the recipient is often not the buyer). Omit for pickup.' },
          },
        },
        ShippingAddress: {
          type: 'object',
          required: ['recipientName', 'postalCode', 'street', 'number', 'neighborhood', 'city', 'state'],
          additionalProperties: false,
          properties: {
            recipientName: { type: 'string', minLength: 2, maxLength: 120 },
            postalCode: { type: 'string', description: 'CEP; 8 digits, with or without a hyphen' },
            street: { type: 'string', maxLength: 160 },
            number: { type: 'string', maxLength: 20 },
            complement: { type: ['string', 'null'], maxLength: 80 },
            neighborhood: { type: 'string', maxLength: 80 },
            city: { type: 'string', maxLength: 80 },
            state: { type: 'string', description: 'UF, e.g. SP', minLength: 2, maxLength: 2 },
          },
        },
        CheckoutResult: {
          type: 'object',
          required: ['reference', 'token', 'status', 'isTest', 'totalCents', 'items', 'checkoutUrl', 'paymentIssue', 'onlinePayments'],
          properties: {
            reference: { type: 'string', description: 'Short code to show to the buyer' },
            token: { type: 'string', description: 'Secret to follow the order; returned only here (and again for a retry with the same Idempotency-Key)' },
            status: { type: 'string', enum: ['pending_payment', 'paid', 'in_fulfillment', 'completed', 'cancelled'] },
            isTest: { type: 'boolean', description: 'A test order (the store is in test mode): no real payment is charged; say so in the confirmation' },
            totalCents: { type: 'integer' },
            items: { type: 'array', items: { type: 'object', required: ['description', 'quantity', 'unitPriceCents'], properties: { description: { type: 'string' }, quantity: { type: 'integer' }, unitPriceCents: { type: 'integer' } } } },
            checkoutUrl: { type: ['string', 'null'], format: 'uri', description: 'Redirect the buyer here to pay' },
            paymentIssue: { type: ['string', 'null'], enum: ['not_available', 'gateway_error', null], description: 'Why there is no payment link yet (`not_available` when the store has no payment gateway: see `onlinePayments`)' },
            onlinePayments: { type: 'boolean', description: 'The store has a payment gateway. False: there is no payment link; tell the buyer the order is under review and the store will contact them to arrange the payment' },
          },
        },
        PaymentLinkRequest: {
          type: 'object',
          additionalProperties: false,
          properties: {
            acceptedMethods: { type: 'array', items: { type: 'string', enum: ['credit_card', 'pix', 'boleto'] } },
            maxInstallments: { type: 'integer', minimum: 1, maximum: 12 },
          },
        },
        ReviewRequest: {
          type: 'object',
          additionalProperties: false,
          required: ['rating'],
          properties: {
            rating: { type: 'integer', minimum: 1, maximum: 5, description: 'Stars, 1 (poor) to 5 (excellent)' },
            comment: { type: ['string', 'null'], maxLength: 1000, description: 'Optional, plain text; blank means no comment' },
          },
        },
        ReviewForm: {
          type: 'object',
          required: ['store', 'reference', 'canReview', 'review'],
          description: 'What the buyer sees on the review page. Render `canReview: false` as "you can rate after the delivery"; with `review` set, show what they said and offer to change it.',
          properties: {
            store: { type: 'object', required: ['name', 'slug'], properties: { name: { type: 'string' }, slug: { type: 'string' } } },
            reference: { type: 'string', description: 'Short order reference shown to the buyer' },
            canReview: { type: 'boolean', description: 'False until something was delivered (and always for cancelled orders)' },
            review: {
              oneOf: [
                {
                  type: 'object',
                  required: ['rating', 'comment', 'updatedAt'],
                  properties: { rating: { type: 'integer', minimum: 1, maximum: 5 }, comment: { type: ['string', 'null'] }, updatedAt: { type: 'string', format: 'date-time' } },
                },
                { type: 'null' },
              ],
            },
          },
        },
        PublicOrder: {
          type: 'object',
          required: ['reference', 'status', 'isTest', 'totalCents', 'createdAt', 'store', 'shippingAddress', 'items', 'shipments', 'payment', 'onlinePayments', 'refund'],
          properties: {
            reference: { type: 'string' },
            status: { type: 'string', enum: ['pending_payment', 'paid', 'in_fulfillment', 'completed', 'cancelled'] },
            isTest: { type: 'boolean', description: 'A test order (placed while the store was in test mode): show a visible "test order" notice on the tracking page' },
            totalCents: { type: 'integer' },
            createdAt: { type: 'string', format: 'date-time' },
            store: { type: 'object', required: ['name', 'slug'], properties: { name: { type: 'string' }, slug: { type: 'string' } } },
            shippingAddress: { oneOf: [ref('ShippingAddress'), { type: 'null' }] },
            items: { type: 'array', items: { type: 'object', required: ['description', 'quantity', 'unitPriceCents'], properties: { description: { type: 'string' }, quantity: { type: 'integer' }, unitPriceCents: { type: 'integer' } } } },
            shipments: {
              type: 'array',
              description: 'An order can have several shipments, with different carriers',
              items: {
                type: 'object',
                required: ['status', 'carrier', 'trackingCode', 'trackingUrl', 'estimatedDeliveryDate', 'items', 'events'],
                properties: {
                  status: { type: 'string', enum: ['pending', 'posted', 'in_transit', 'delivered', 'failed'] },
                  carrier: { type: ['string', 'null'] },
                  trackingCode: { type: ['string', 'null'] },
                  trackingUrl: { type: ['string', 'null'], format: 'uri', description: 'The carrier\'s own tracking page for this code (null when the carrier is not known or has no link)' },
                  estimatedDeliveryDate: { type: ['string', 'null'], format: 'date' },
                  items: { type: 'array', items: { type: 'object', required: ['description', 'quantity'], properties: { description: { type: 'string' }, quantity: { type: 'integer' } } } },
                  events: {
                    type: 'array',
                    description: 'The shipment timeline, newest first: status changes and notes the store chose to show',
                    items: {
                      type: 'object',
                      required: ['occurredAt', 'status', 'description', 'location'],
                      properties: {
                        occurredAt: { type: 'string', format: 'date-time' },
                        status: { type: ['string', 'null'], enum: ['pending', 'posted', 'in_transit', 'delivered', 'failed', 'cancelled', null] },
                        description: { type: 'string' },
                        location: { type: ['string', 'null'] },
                      },
                    },
                  },
                },
              },
            },
            payment: {
              type: ['object', 'null'],
              required: ['status', 'checkoutUrl'],
              properties: { status: { type: 'string', enum: ['pending', 'paid', 'failed', 'canceled', 'refunded', 'partially_refunded'] }, checkoutUrl: { type: ['string', 'null'], format: 'uri' } },
            },
            onlinePayments: { type: 'boolean', description: 'The store takes payments online now. False while the order waits for payment: show "pedido em verificação" (the store will get in touch to arrange the payment), not a pay button' },
            refund: {
              type: ['object', 'null'],
              description: 'Money returned to the buyer (null while nothing was refunded or is being refunded). `pending`: a refund was requested and the payment gateway has not confirmed it yet.',
              required: ['status', 'refundedCents', 'pendingCents'],
              properties: {
                status: { type: 'string', enum: ['pending', 'partial', 'full'] },
                refundedCents: { type: 'integer', description: 'Already returned' },
                pendingCents: { type: 'integer', description: 'Requested, waiting for the gateway' },
              },
            },
          },
        },
      },
    },
  };
}
