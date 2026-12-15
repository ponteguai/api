# Changelog

All notable changes to this project are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow [SemVer](https://semver.org/).

## [0.7.0] - 2026-12-14

Deploy: one additive migration runs before this version starts (automatically through `deploy.yml`): `0014_order_reviews.sql` (the `order_reviews` table with row level security, two `stores` switches and the notification ledger's new kinds, events and outcomes). Existing stores keep working: the e-mail request is on by default, the WhatsApp one is off. Dashboard 0.6.0 has the reviews page and the switches; storefront 0.4.0 and Casa del Raro 0.11.0 have the rating page.

### Added

- **Order reviews.** After delivery the buyer rates the order from 1 to 5 stars with an optional comment (up to 1000 characters) and can change it later. An order can be rated once it has a delivered shipment or is completed, never when it is cancelled (`422` before that). Public: `GET`/`POST /v1/public/orders/{token}/review` (from the tracking page) and `GET`/`POST /v1/public/reviews/{code}` (from the link in the request message; the code is a signed, per-order value that only allows rating that order). Admin: `GET /v1/reviews` (filters `storeId`, `orderId`, `rating`; paginated) and `GET /v1/reviews/summary` (average and count per star). Reviews are private to the store: there is no public list.
- **Review requests.** A job (`REVIEW_REQUEST_INTERVAL_SECONDS`, default 900) asks for the review a day after delivery and reminds once about 4 days after delivery (at least 2 days after the request), up to 14 days after delivery and 20 sends per run. Two store switches: `notifyBuyersReviewEmail` (default on) and `notifyBuyersReviewWhatsapp` (default off, needs a connected channel and a usable phone). It never asks about test, cancelled or erased orders or orders already rated, and sends once per order, event and channel through the notification ledger (kinds `review_request` and `review_request_whatsapp`, events `review_request` and `review_reminder`, new outcomes `skipped_no_link` and `skipped_reviewed`), safe with several replicas. The link points to the store's external front-end, its active custom domain, or `https://<PLATFORM_DOMAIN>/<slug>`, in that order.
- **LGPD.** The customer data export includes the review; erasing a customer removes the comment and keeps the stars. Deleting a company removes its reviews.

### Changed

- **Changing plan during a trial ends the trial.** The trial belongs to the plan it started on. When the billing portal moves a `trialing` subscription to another price, the webhook ends the trial at once (`BillingGateway.endTrial`: Stripe `trial_end: now`, no proration), so the new price is charged from that moment and a trial of a cheap plan cannot run a bigger one for free.

## [0.6.0] - 2026-12-14

Deploy: one additive migration runs before this version starts (automatically through `deploy.yml`): `0013_store_banners.sql` (a `banners` column on `stores`, default `[]`). Nothing else changes for existing stores. Dashboard 0.5.0 has the editor; storefront 0.3.0 and the public MCP 0.5.0 read the new field.

### Added

- **Home banners per store.** A store keeps an ordered list of at most 6 banners for its home page: `banners` on the store (`GET`/`PATCH /v1/stores/{id}`; send the complete list to change it, `[]` removes them all). Each banner has a wide picture (`imageUrl`) and an optional phone picture (`mobileImageUrl`), a required description (`alt`), optional `title`, `text` and button label (`ctaLabel`), an optional `link`, a `tone` (`dark`/`light`) and a text `position` (`left`/`right`), an `active` switch and an optional schedule (`startsAt`, inclusive, and `endsAt`, exclusive). The link is optional and is either an https address or an **internal page of the store** (a path such as `/perfumes`); `javascript:`, `//host`, `http:` and credentials are refused, and a button label needs a link. Pictures are https URLs or images uploaded with the existing `banner` purpose (tenant ownership and the upload are checked, like the logo). There is no per-plan limit.
- **The public profile shows the visible ones.** `GET /v1/public/stores/{slug}` has `banners`: only the banners that are switched on and inside their schedule right now, in the owner's order, without the switch and the schedule. The profile is cached for a short time, so a schedule change shows up within that time.
- The storage sweep keeps pictures that banners use. The audit log records that `banners` changed (the content is redacted, like other non-scalar fields). The MCP tool `update_store_settings` takes `banners`, and `get_store` returns them.

## [0.5.1] - 2026-12-14

### Fixed

- **Migration `0009_store_external_frontend_url.sql` failed on a database that already had stores** (`check constraint "stores_extra_origins_need_main_check" of relation "stores" is violated by some row`), which stopped the 0.5.0 deploy. `stores` has `FORCE ROW LEVEL SECURITY` and a migration runs without a tenant scope, so for a migration role that does not bypass RLS the `update` that moves each store's first origin to `external_frontend_url` matched no row, and the constraint added after it failed. The migration now relaxes the policy for that statement only (as `0001` already does for `store_domains`) and forces it again. CI and local databases migrate as a superuser, which bypasses RLS, so it never showed there; the new `migrations-with-data.integration.test.ts` runs 0009 as a non-bypass table owner over stores that have origins, and fails on the old file.
- **If you deployed 0.5.0 and it stopped at 0009:** the failed migration was rolled back as a whole, so the database is at `0008` (`0007` and `0008` were applied). Deploy 0.5.1; it applies `0009` to `0012`. Until then the running version (0.4.0) has no `design_runs` table, so the AI design suggestions fail; nothing else is affected.

## [0.5.0] - 2026-12-12

Deploy: four migrations run before this version starts (automatically through `deploy.yml`): `0007_remove_ai_design.sql` (drops the `design_runs` table and the `designRunsPerMonth` key of the plan limits, constraint included), `0008_whatsapp_buyer_notifications.sql` (three `stores` switches, default off, and the notification ledger's new kinds and outcomes; additive) and `0009_store_external_frontend_url.sql` (the store's main address: see below; it moves each store's first allowed origin to the new column and **keeps at most the next three** as "also allowed", dropping the rest), and `0010_customer_erasure.sql` (`customers.erased_at`; additive). The environment variables `DESIGN_LLM_MODEL` and `DESIGN_AI_PER_HOUR` are no longer read (the startup warns when they are set); `LLM_API_KEY`, `LLM_API_URL` and `LLM_MODEL` now serve the WhatsApp agents only. Dashboard 0.4.0 must ship with this version (it no longer sends or reads the design limit, and it has the WhatsApp switches).

### Added (payment reminders)

- **WhatsApp payment reminders** for unpaid orders: a new store switch `notifyBuyersWhatsappOnUnpaid` (off by default; `handoffAlertPhone` is the other new store setting of `0011_whatsapp_sales_loop.sql`). A job in the API reminds the buyer of a `pending_payment` order (never a test order, at most 72 hours old) with its payment link, two hours after the order was created and again after 24 hours, only while the link is valid and only when the order has a usable phone and the store a connected channel. Once per order and reminder through the notification ledger (kind `payment_reminder_whatsapp`, events `reminder_1` / `reminder_2`, outcomes `sent`, `failed`, `skipped_paid`, `skipped_expired`, `skipped_no_phone`, `skipped_no_channel`), at most 20 per run, safe with several replicas. New optional variable `PAYMENT_REMINDER_INTERVAL_SECONDS` (default 600, 60-3600); the job always runs and each store opts in with its switch. Migration `0012_payment_reminder_events.sql` widens the ledger's `event` check (additive; it runs before this version starts). Abandoned carts are not reminded about: they only exist in the buyer's browser. Dashboard 0.4.0 has the switch.

### Added (analytics)

- **Funnel by agent** (`GET /v1/analytics/agents?from=&to=&storeId=`, permission `read`, never cached): from the conversations **started** in the period (São Paulo calendar days, default the last 30, at most 366; `storeId` limits it to one store's channels) to the agent's answers, hand-offs to a person, custom requests and approved quotes, orders (placed by the agent or created from an approved quote; never test or cancelled ones), paid orders and revenue net of refunds, plus the agent's replies sent in the period. Conversations of channels without an agent come as `agentId: null`, "Sem agente". No migration: it reads `orders.conversation_id` from `0011_whatsapp_sales_loop.sql`. New module `analytics`; documented in the dashboard OpenAPI (`AgentFunnel`). Dashboard 0.4.0 has the page.

### Added (quote loop and staff hand-off)

- **Custom quotes reach the customer.** `POST /v1/order-requests/:id/approve` takes `notifyCustomer` (default `true`; the dashboard sends the checkbox's value). After the order is created (pending payment) and the transaction committed, the API creates the payment link (Pagar.me) and sends the customer a WhatsApp message with the items, the total and the link, through the store's connected channel; it is also saved in the conversation as an agent message, so the agent sees it when the customer answers. Without Pagar.me the message asks the customer to reply. The response is the order plus `customerNotification`: `sent`, `no_channel`, `failed` or `skipped`; a failure never undoes the order. The MCP tool `approve_order_request` takes `notifyCustomer` and returns the same field.
- **Where an order came from.** `orders.source` (`storefront`, `agent`, `quote`, `manual`) and `orders.conversation_id` (`0011_whatsapp_sales_loop.sql`; additive, `null` for older orders). Orders the agent creates and orders made from an approved quote carry the conversation.
- **Better hand-off to the staff.** When the agent hands a conversation over, the e-mail to owners and admins carries the reason, a **summary** written by the agent (`handoff_to_human` takes an optional `summary`) and the last six messages; a new store setting `handoffAlertPhone` also sends it by WhatsApp to that number (through the store's channel).

### Added (evals)

- **Multi-turn and transcript evals.** `evals/conversations.eval.ts` runs whole conversations (several customer messages in a row) and `evals/transcripts.eval.ts` replays the anonymised transcripts in `evals/transcripts/` against the real agent. `pnpm evals:export-transcript` turns a conversation of the database into such a file, removing names, phones, e-mails, document numbers, addresses and links (`src/shared/domain/anonymize.ts`); review the file before committing it.
- **Cost and latency per reply.** The provider reports the tokens of each call (the Prometheus counters `ponteguai_llm_tokens_total`), the evals print a table with tokens, calls and latency per case (and the estimated cost when `EVAL_PRICE_INPUT_PER_MTOK` / `EVAL_PRICE_OUTPUT_PER_MTOK` are set) and fail over the budgets `EVAL_MAX_P95_LATENCY_MS` (default 45000) and `EVAL_MAX_TOTAL_TOKENS_PER_CASE` (default 40000).
- **Release gate.** The workflow `ai-evals-release.yml` ("AI evals (release)") runs the **core** evals (`pnpm test:evals`: the 13 behaviour cases plus the cost and latency budgets, a few minutes) on every pull request to `main` and fails without the `LLM_API_KEY` secret; mark it as a required check of `main`. The slower multi-turn conversations and transcript replays are in `pnpm test:evals:full`, which `ai-evals.yml` runs weekly and on demand (pull requests to `dev` run the core suite). Both workflows evaluate `google/gemini-2.5-flash`, the production model, unless `EVAL_MODEL` says otherwise. The gateway's rate limit makes the full suite take about 20 minutes (each rate-limit refusal is waited out for 61 s).


- **LGPD export and erasure of a customer** (`GET /v1/customers/:id/export`, `POST /v1/customers/:id/erase` with `{ confirmName }`; new permission `privacy:manage`: owner and admin; audited without the data as `customer.exported` / `customer.erased`). The export is one JSON file with the customer, orders (address, notes, shipments, payments, refunds), custom order requests and the WhatsApp conversations with the customer's number. The erasure keeps orders and payments (fiscal records) but anonymizes them: the customer becomes "Cliente removido" (`erasedAt`, read-only), orders lose address, notes and tracking token, shipments lose their contact, conversations with the number are deleted with their messages, custom requests lose name, phone and notes; refused while the customer has orders in progress. Migration `0010_customer_erasure.sql` (`customers.erased_at`). `Customer` responses carry `erasedAt`.
- **Alerts**: a health monitor e-mails `PLATFORM_ALERT_EMAILS` when a platform problem lasts (two checks in a row), repeats it every `ALERT_REMINDER_HOURS` and says when it recovered; checks every `HEALTH_MONITOR_INTERVAL_SECONDS`. The health report has a new reason `ai_queue_backlog` (a queued AI job due for more than `ALERT_QUEUE_BACKLOG_SECONDS` was not picked up; `aiJobs.overdue` and `aiJobs.oldestOverdueSeconds` in `GET /v1/admin/health`). A store's owners and admins are e-mailed when a connected WhatsApp channel drops. New optional variables: `PLATFORM_ALERT_EMAILS`, `HEALTH_MONITOR_INTERVAL_SECONDS`, `ALERT_QUEUE_BACKLOG_SECONDS`, `ALERT_REMINDER_HOURS`.

### Added (AI evals)

- **AI evals of the WhatsApp agent** (`pnpm test:evals`, `evals/`): 13 behaviour checks of the real prompt, tools and tool loop against a real model, with an in-memory store (prices come from tools, custom requests in the first person, orders only after confirmation, photos, order status, hand-off, prompt injection, language, scope, plain text). The `AI evals` workflow runs them when the agent's code changes, weekly and on demand; it needs the repository secret `LLM_API_KEY` (skipped without it). `evals:typecheck` runs in CI. No change to the API itself.

### Added (buyer WhatsApp notifications)

- **WhatsApp messages to buyers, per store**, like the e-mails: `notifyBuyersWhatsappOnOrder`, `notifyBuyersWhatsappOnShipment` and `notifyBuyersWhatsappOnRefund` in `GET/PATCH /v1/stores/:id` (also in the admin OpenAPI and the authenticated MCP `update_store_settings`), all off by default. When on, the buyer gets the order summary (with the payment link), the shipment status (with the tracking code and link) or the refund, at the order customer's phone, through the store's connected WhatsApp channel; nothing is sent without a phone or a connected channel. One message per event (shipments and refunds are recorded in the notification ledger under their own kinds, with the outcomes `skipped_no_phone` and `skipped_no_channel`), never retried, never failing the request, and never stored as a conversation message.
- Internal: the channels, the Evolution gateway and the instances' credentials moved to a `MessagingModule` that the assistant, orders, payments and storefront modules import (`BUYER_WHATSAPP`).

### Removed

- **The AI design generation** (`POST /v1/stores/:id/theme/suggest`, the design model, the reference-site reader, its hourly limiter and the `design_llm` health entry). The theme itself (`GET/PUT /v1/stores/:id/theme`, preview tokens, the public `theme`) stays, as do the authenticated MCP tools that read and publish a design. `GET /v1/stores/:id/theme` returns `{ theme }` without `aiEnabled`.
- **The `designRunsPerMonth` plan limit** and every design-run counter: plan `limits` have five keys now, `usage` of `GET /v1/billing` and of the admin tenant detail has no `designRuns`, and `GET /v1/admin/ai-usage` has no design-run column, total or unit cost (the estimate is R$ 0,02 per reply). The OpenAPI documents are regenerated.
- The fake model of the e2e stack (nothing calls a model there any more).

### Added

- **`externalFrontendUrl`** in the public store resolve and store profile answers (`GET /v1/public/resolve`, `GET /v1/public/stores/:slug`): the store's own frontend, i.e. its main address, or null. Storefronts must not render such a store, only point visitors to that address.
- Buyer e-mails (order confirmation, shipment, refund) of a store with an external frontend get an "Ir para a loja" button to that address.

### Changed

- **The WhatsApp agent always speaks in the first person** ("eu", "vou verificar") and no longer talks about "the team" as the one who will follow up (only a real hand-off to a person says so). After it creates a custom (pedido avulso) request it tells the customer to wait while it returns with the quote ("Aguarde que retorno com a cotação"), without promising a price or availability. Prompt rules, tool descriptions and tool notes changed; the dashboard's instructions template says the same.
- **The store's own frontend has an explicit main address.** `PATCH /v1/stores/:id` takes `externalFrontendUrl` (an https origin, `null` clears it; also in the admin OpenAPI and the MCP `update_store_settings`), and `allowedOrigins` now only lists the origins that are "also allowed" to call the public API: at most **3** (it was 10), only while the store has a main address (clearing the main address clears them too; the main address is never repeated in the list). Both can call the public API from a browser (CORS) and both show in the platform admin search. Migration 0009 moves each store's first origin to `externalFrontendUrl`.
- **A store has either an external frontend (a main address) or a custom domain, never both.** Adding a custom domain to a store with a main address, or setting a main address on a store with a custom domain, is refused with a `422` business-rule error (clearing the address, or removing the domains, is always allowed). A host lookup (`resolve?host=`) of a store with a main address answers `404` even for a domain registered before, and a path lookup returns `customDomain: null`.

## [0.4.0] - 2026-12-11

Deploy: four migrations run before this version starts (automatically through `deploy.yml`): `0003_plan_grants.sql`,
`0004_announcements.sql`, `0005_tenant_deletion.sql` and `0006_brand_accents.sql`, all additive (new tables, policies, a guarded purge function, a
delete trigger on `tenants`, and the brand index rebuilt to ignore accents). New optional environment variable `MCP_HEALTH_URL` (default `http://mcp:3100/health`, `off` to
skip). Announcements start a background dispatcher in every API process.

### Added (platform admin)

- **Plan grants**: the admin can grant a tenant a plan without Stripe (courtesy, partnership, test companies), with a required
  reason and an optional expiry (`GET/POST /v1/admin/tenants/:id/plan-grant`, `POST .../revoke`, migration 0003). An active grant
  takes precedence over the subscription and the default plan (limits, AI replies, design runs, `GET /billing` with
  `planSource` and `grant`); the Stripe subscription, if any, keeps being billed with its own plan's fee; a granted tenant
  without a subscription pays nothing. Tenant list, detail and overview show the effective plan and its source.
- **Announcements**: service notices (maintenance, new prices) e-mailed to the owners (optionally admins) of all active
  companies, of the companies on given plans (granted plans included) or of chosen companies, with preview, test-to-self and an
  idempotent, resumable background send in small batches (`/v1/admin/announcements`, migration 0004).
- **Tenant deletion** (also how an LGPD erasure request for a whole company is served): `POST /v1/admin/tenants/:id/delete`
  with `confirmName` (suspended tenants only, 202) and `GET .../deletion`. Resumable steps: Stripe cancellation with the final
  fee settlement, credentials and secrets, WhatsApp instances, Vercel domains, storage files, then every tenant row, plan
  grants, announcement deliveries and audit entries in one transaction (guarded functions, migration 0005). A platform-level
  record and two platform audit entries are kept; the suspension cannot be lifted once a deletion exists.
- **Platform health**: `GET /v1/admin/health` (status `ok/degraded/down` with reasons, version, uptime, migrations,
  integration configuration with in-memory last success/last error, MCP server reachability and version, AI job failures in
  24 h) and a rate-limited `POST /v1/admin/health/check/{llm|evolution}` live check.
- **WhatsApp channels and AI usage across tenants**: `GET /v1/admin/channels` (agent, last inbound/outbound, conversations
  waiting for a person, attention reasons: disconnected, no agent, agent inactive, agent not answering) and
  `GET /v1/admin/ai-usage?month=` (AI replies and design runs vs plan limits, dead/failed AI jobs, estimated cost, totals).
- **Global search**: `GET /v1/admin/search?q` across tenant names, store slugs (current and former) and names, custom domains,
  allowed origins, member e-mails/names and pasted tenant/store/order ids; exact matches first.

### Fixed (catalog)

- **Brands ignore accents**: the brand filter (`?brand=`, dashboard and public API, MCP `list_products`), the facets and the
  text search (`q`, name and brand) compare ignoring accents as well as case, so "Lancôme", "Lancome" and "LANCOME" are one
  brand; the facet shows the most used spelling (the accented one on a tie). Plain `translate()`, no extension; migration
  `0006_brand_accents.sql` rebuilds the brand index on the same expression.

### Fixed (platform admin)

- The tenant detail counted agents, AI replies and design runs in the system scope, where those tables are invisible, so they
  always read 0; they are now counted in the tenant's own scope.

### Fixed

- **WhatsApp agent could not quote or create orders after the first message**: tool results (and so the product ids) are not
  kept between customer messages, and models then sent the product **name** as `productId`, which `quote_cart` and
  `create_order` rejected ("não consegui adicionar ao carrinho", "houve um problema ao processar seu pedido"). Both tools now
  accept a name that identifies exactly one published product (case, accents and spacing ignored, or the only search match) and
  otherwise answer with the candidates (`productId`, name, price) so the model can pick; unpublished or foreign products are
  still refused. The prompt and the tool descriptions tell the model to search again in each message.
- **Customers left without an answer**: when an AI job gives up (`dead`) and the customer's last message is still unanswered,
  the customer now gets "Vou chamar um atendente para continuar com você…" and the conversation is handed to a person (the staff
  e-mail alert is unchanged). A rate-limit refusal from the model ("Rate limit exceeded", 429) is retried after at least about a
  minute instead of the short backoff, so per-minute limits (e.g. 5 requests/minute on a free AI Gateway tier) do not burn all
  the attempts.
- **Markdown in WhatsApp**: replies are converted to WhatsApp formatting (`*   item` → `- item`, `**bold**` → `*bold*`,
  headings → bold line, `[label](url)` → `label: url`), and the prompt asks for plain text.

### Added

- **The WhatsApp agent sends product photos**: a new tool, `send_product_photos`, comes with `search_catalog` (no new toggle;
  existing agents get it). Asked for photos, the agent queues up to 5 products and, right after its reply, the platform sends
  **every photo of each product, grouped by product**, the first one with the name and price as caption (at most 20 photos per
  reply; products without photos or beyond the limit are reported to the model). Photos go out as WhatsApp images through
  Evolution (`POST /message/sendMedia`, new `MessagingGateway.sendImage`); one the gateway cannot deliver is sent as a link at
  the end. Each photo is stored in the conversation as "📷 <name · price> (n/total)". `search_catalog` returns each product's
  `brand` and its number of `photos` (no links, so the model does not paste them).
- When the catalog has no match, the agent offers a custom order request (wholesale included) instead of only saying the
  product is unavailable.

## [0.3.0] - 2026-12-11

No migration and no new environment variable.

### Added

- **Orders without online payment**: `onlinePayments` on the public store profile (`GET /v1/public/stores/{slug}`), on the
  checkout answer and on the public order page: `true` when the store has payment gateway credentials (test or live). Without
  them, checkout still creates the order (`pending_payment`) but no longer tries a payment link (`paymentIssue: "not_available"`,
  `onlinePayments: false`), and the team alert says to contact the buyer to arrange the payment (the buyer e-mail already says
  the store will send the payment instructions). Storefronts show "Fazer pedido" and "pedido em verificação" instead of "Pagar".
  Documented in the public OpenAPI.

## [0.2.0] - 2026-12-11

Deploy: the migrations (`0002_product_brand_tags.sql`, additive) run before this version starts — automatically when the release deploys through `deploy.yml`, or `db:migrate:prod` by hand. No new environment variable; the API needs outbound HTTPS to `brasilapi.com.br` and `viacep.com.br` for the CEP lookup (without it the lookup answers 503 and address forms stay manual).

### Added

- **Automatic deploy**: `release.yml` calls the new `deploy.yml` after publishing the images; it runs `ponteguai-infra/scripts/deploy.sh api <version>` on the VPS over SSH (migrations, start, health check, automatic rollback to the previous tag). Also runnable by hand (Actions > Deploy) to redeploy or roll back. No-op with a notice until the `production` environment has `DEPLOY_HOST`; setup in ponteguai-infra `docs/deploy.md#automatic-deploy`.
- **CEP lookup for address forms**: `GET /v1/public/postal-codes/{postalCode}` (public, rate limited per IP like the rest of `/v1/public`, CORS for any store's address, `Cache-Control: public, max-age=86400`) returns `{ postalCode, street, neighborhood, city, state }` so storefronts and the dashboard can prefill an address as soon as the CEP is typed. New module `postal-codes`: BrasilAPI first, ViaCEP as fallback (3-second timeout each, instrumented as `brasilapi`/`viacep`), provider text sanitized, answers cached in memory (found: 24 h, not found: 1 h, at most 5,000 CEPs). 400 for anything but 8 digits, 404 when a provider says the CEP does not exist, 503 `service_unavailable` when every provider failed (forms then stay manual). No new environment variable.
- **Optional SKU on product creation**: `POST /v1/products` and the MCP tool `create_product` accept a missing or blank `sku` and generate a readable one from the name plus a random suffix (`DIOR-SAUVAGE-EAU-7K3F`: the first three words without accents, a 4-character suffix without 0/O/1/I/L); a collision draws another suffix (up to 5 attempts, each in its own transaction). A SKU given explicitly is validated and conflicts exactly as before.
- **Product brand and tags** (migration `0002_product_brand_tags.sql`, additive: older API versions ignore both columns). A product has an optional `brand` (kept as typed, up to 80 characters, compared case-insensitively) and up to 20 `tags` (stored lowercase, unique, up to 40 characters, no commas). Dashboard API: `brand`/`tags` on `POST`/`PATCH /v1/products` (`null` clears), `GET /v1/products?brand=&tag=` (repeat `tag` to require several; at most 5), `q` now also matches the brand, and `GET /v1/products/facets` lists the brands and tags in use with product counts. Public API: `brand` and `tags` on `Product`, `GET /v1/public/stores/{slug}/products?brand=&tag=` (same rules; `q` also matches the brand), and `GET /v1/public/stores/{slug}/facets` (brands and tags of the published products, most used first, cacheable for 60 seconds). MCP: `list_products` filters by `brand` and `tags`, `create_product`/`update_product` accept them, and the new read-only tool `list_catalog_facets`. Audit entries record brand and tag changes.

## [0.1.0] - 2026-12-09

### Added

- **Image publish**: `release.yml` now also builds and pushes `ghcr.io/<owner>/api` (runtime stage) and `ghcr.io/<owner>/api-tools` (the `build` stage, for the one-off jobs) tagged with the `package.json` version, so the VPS pulls images instead of building them. The image publish runs in the same workflow because a tag pushed with `GITHUB_TOKEN` starts no other workflow.

### Removed
- **Environment variables nobody sets in production**, to keep the configuration small: `METRICS_TOKEN` (and with it `GET /metrics`: the metrics are still collected in memory and asserted by the tests, but no longer exposed), `STORAGE_PUBLIC_BASE_URL` (public image URLs are always the Supabase bucket URL), and the three address overrides that only existed for tests: `VERCEL_API_URL`, `CLERK_API_URL` and `STRIPE_API_BASE_URL` (the API always calls Vercel, Clerk and Stripe at their own addresses; tests inject the adapters, and the e2e stack redirects `api.clerk.com` and `api.vercel.com` to its fakes like it already did for Pagar.me). If any is still set, the API boots and logs one warning that it is ignored. The e2e stack now publishes uploaded images under `PUBLIC_API_URL=https://media.e2e.test` (`/v1/dev-uploads/<key>`).

### Changed

- **Migrations squashed into one baseline** (`0001_init.sql`), before the first deployment: no database had run the 27 incremental migrations written during development, so they were concatenated, in order, into a single file (verified against a database built from the originals: columns, constraints, indexes, policies, triggers, functions, grants and the seeded default plan are identical, and the full suite passes on it). The migration names in the entries below (`0013_ai_jobs`, `0025_billing_plans`, ...) now refer to sections of that file. Every later change is a new numbered file (`0002_...`). Databases that ran the old files (the sandbox, which is rebuilt) cannot be upgraded in place and are recreated.

### Added

- **Shared Evolution behind a gatekeeper** (migration `0027_channel_instance_token.sql`): `EVOLUTION_INSTANCE_PREFIX` makes `EVOLUTION_API_KEY` a gatekeeper project key. Channels are created, connected and deleted through `/gatekeeper` with `X-Project-Key`, instances are named `<prefix><id>`, and the per-instance token returned at creation is stored encrypted (`channels.instance_token_ciphertext`, covered by `credentials:rewrap`) and used to set the webhook and settings, read the connection state and send messages. A failed webhook setup or token storage deletes the new instance. `doctor` checks the project key with a probe instance. Without the prefix nothing changes.
- **Supabase CA in the image**: `certs/supabase-ca.crt` (Supabase Root 2021 CA, public) is copied into the API image and exposed through `NODE_EXTRA_CA_CERTS`, so `sslmode=require` database URLs (which `pg` verifies) work against Supabase's poolers without extra setup.
- **Release automation**: `release-pr.yml` opens/updates the `dev` → `main` release PR from the top `CHANGELOG.md` entry, `release.yml` tags `vX.Y.Z` and publishes the GitHub release when `package.json` changes on `main`, and `scripts/check-release.mjs` (also the CI job "Version & CHANGELOG" on PRs to `main`) fails when `package.json`, the top changelog entry and the release tags disagree. `.github/copilot-instructions.md` documents the conventions.
- **End-to-end suite in `e2e/`** (Playwright, no browser): the API contract specs and the shared backend harness (embedded or external Postgres, the API, fakes of Pagar.me, Vercel, SMTP, the LLM and the Clerk Backend API, the seed) that the storefront's and the dashboard's own `e2e/` projects import; replaces the standalone `ponteguai-e2e` repository. `pnpm e2e:up`, `pnpm e2e`, `pnpm e2e:down`, `pnpm e2e:typecheck`, `pnpm e2e:lint`; CI job `e2e`. See `e2e/README.md`.
- **Subscription plans in the database, managed by the platform admin** (migration `0025_billing_plans.sql`; platform-level tables `billing_plans` and `billing_plan_prices`, RLS enabled and forced: readable by every tenant, writable
  only in the system scope, no delete; a plan's key and the default flag are immutable by trigger; exactly one default plan, seeded as `default` / "Padrão", fee 0, unlimited, trial 0; at most one `current` price per plan; `subscriptions.stripe_price_id`
  remembers the price a tenant actually subscribed to). Plans have a fee (`feeBps`), limits (`stores`, `members`), `trialDays` (first subscription), `sortOrder`, `active | archived` and prices; a price change is a new Stripe price and the old one
  is **retired but kept: subscribers are grandfathered** and still resolve to their plan through it. The plans are read through an async `PlanCatalog` port (Drizzle adapter, 30 s in-memory cache invalidated by writes on the same instance; other
  instances can be up to 30 s stale) used by the entitlement checker, checkout, the fee computation (**the fee rate is read from the plan at invoice creation**, so an edit applies from the next renewal invoice), billing status, the admin overview/tenants and the doctor.
- **Admin plan API** (platform admin, tag `Admin`, rate limited, every write audited in the same transaction as `admin.billing.plan.created | updated | price_changed | archived | unarchived`): `GET /v1/admin/billing/plans` (`X-Total-Count`, subscribers per
  plan and per price) and `/:id`, `POST` (a new Stripe Product + monthly BRL Price from `monthlyPriceCents`, or an existing `stripePriceId` validated against Stripe; optional `Idempotency-Key`; `422 billing_not_configured` without Stripe), `PATCH /:id`,
  `POST /:id/price` (answers `subscribersOnRetiredPrices` and `portalSync: done | manual`: the new price is added to the Stripe Billing Portal's allowed subscription updates when possible), `POST /:id/archive` and `/unarchive`. There is no delete.
- **Plan limits for WhatsApp numbers, AI agents, AI replies and AI design runs** (migration `0026_plan_usage_limits.sql`): `limits` now always has six keys (`stores`, `members`, `channels`, `agents`, `aiRepliesPerMonth`, `designRunsPerMonth`; `null` =
  unlimited; every key must be sent on create and update, so an omission can never mean "unlimited"; the database check constraint enforces the shape and existing plans become unlimited in the new dimensions). `channels` and `agents` are checked when
  creating them (`402 plan_limit_reached`); `aiRepliesPerMonth` counts the agent's outgoing messages in the calendar month in Brazil (UTC-3) and, when used up, the agent **hands the conversation to a person without calling the model** (the customer is told
  and the staff is e-mailed, like the hourly limit); `designRunsPerMonth` counts design suggestions that returned a result (new tenant table `design_runs`, RLS) and is checked before the hourly allowance. `GET /v1/billing` returns `usage`
  `{ stores, members, channels, agents, aiReplies, designRuns }` plus `monthlyPeriod`, and `GET /v1/admin/tenants/:id` the same usage against the limits. The `EntitlementChecker` port gained `assertCanAddChannel`, `assertCanAddAgent`,
  `aiRepliesAvailable`, `assertCanRunDesign` and `recordDesignRun`. The doctor's untouched-default-plan warning now considers all six limits.
- `pnpm run billing:import-plans -- --file plans.json [--dry-run] [--trial-days=N]` (+ `:prod`): loads the old `BILLING_PLANS` JSON into the database without creating Stripe objects (prices validated against Stripe when configured), idempotent by plan key.
- `pnpm run doctor`: `billing plans` (exactly one default plan; a warning while it is still fee 0 and unlimited), `stripe: plan prices` now reads the database (every current price active, monthly, BRL and with the stored amount; retired prices and archived
  plans with subscribers as information) and a `platform admin (clerk role)` entry with the Clerk steps.
- **Platform admin is a Clerk role**: `PlatformAdminChecker` port with a Clerk adapter that, after the normal session verification, reads the user through the Clerk Backend API (`users.getUser`) and requires `publicMetadata.role === "admin"` (strict equality;
  `unsafeMetadata`, the token and request headers are never trusted). Cached per user for 30 s (positive and negative, bounded), **fails closed** (a Clerk error, `429` or a lookup over 3 s answers `503 service_unavailable`, never grants, never cached).
  Optional env `CLERK_API_URL` (Clerk's Backend API base URL; https in production) lets tests and e2e point it at a fake Clerk (`FakeClerk`). `FakeStripeServer` and `FakeBillingGateway` test doubles.

- **Store test mode**: a store whose Pagar.me key is a sandbox key (`sk_test_...`, derived non-secret `mode` on `payment_credentials`) places **test orders** (`orders.is_test`, set at creation from the store's current mode, never changed). Migration
  `0024_store_test_mode.sql` (`payment_credentials.mode`, `orders.is_test`, the paid-at index narrowed to live orders plus a small test-orders index; no new tables, RLS unchanged) and `pnpm run credentials:backfill-mode` (+ `:prod`, `--dry-run`) to set the mode of existing credentials
  (the migration cannot decrypt). API: `mode` on the credentials status/save responses, `paymentsMode` (`test | live | none`) on store responses, `isTest` on dashboard orders (list, detail, summary rows, MCP), `GET /v1/orders?test=all|exclude|only` (default `all`), `orders.testOrders` on
  the dashboard summary, `testMode` on the public store profile, `isTest` on the public checkout answer and order page, admin `paymentsMode`/`testOrders` per store and `orders.testLast7d`, MCP `list_orders` `test` filter. Buyer e-mails of test orders keep being sent with a `[TESTE] ` subject prefix and a
  notice as first line; the audit entry of a credential save records `mode: { before, after }`. See the README ("Store test mode").
- **Vercel domain provisioner** (`VercelDomainProvisioner`, plain `fetch` against Vercel's REST API: add / get / verify / remove project domain and domain configuration) behind the existing `DomainProvisioner` port, env
  `VERCEL_API_TOKEN`, `VERCEL_PROJECT_ID`, `VERCEL_TEAM_ID`, `VERCEL_API_URL` (all-or-nothing validation), a development adapter when Vercel is not configured outside production, idempotent add/remove, TXT ownership challenge, retriable
  `429` for Vercel's domain-add limit, timeouts, token never logged or returned; `pnpm run doctor` check `vercel (custom domains)` (token, project, domain count, Hobby-plan warning); `FakeVercel` test server.
- **`dnsInstructions`** (`{ type: CNAME | A | TXT, host, value, purpose }[]`) and `statusReason` on the domain responses (list, create, verify), computed from Vercel's recommended records (CNAME for subdomains, A for apex, TXT challenge when needed).
- **Trusted frontend rate limiting**: `FRONTEND_TRUST_TOKEN` (min 32 chars); `/v1/public/*` requests with a matching `X-Frontend-Token` (timing-safe) and a valid `X-Client-Ip` are rate limited by that visitor IP; ignored otherwise.
  A matching token **without** a valid `X-Client-Ip` (the storefront's host resolution and catalog reads) is counted on the public read limiter in one shared `public-frontend` bucket with `FRONTEND_RATE_LIMIT_PER_MINUTE`
  (default 6000, min 100; same `RateLimitStore`, fails open); checkout and the other fail-closed limiters never use it. README note on caching `/v1/public/resolve` behind Cloudflare.
- Quality tooling: ESLint 9 (flat config, type-aware typescript-eslint), `pnpm lint` / `pnpm lint:fix`.
- `pnpm test:coverage` (Node's built-in coverage: text table + `coverage/lcov.info`), thresholds enforced in CI only.
- GitHub Actions: CI (typecheck, lint, unit + database suites, coverage artifacts, Docker build), CodeQL, Dependabot,
  pull request template.
- Multi-stage `Dockerfile` (non-root, production dependencies only, `tini`, health check on `/health/live`) and `.dockerignore`.
- `SECURITY.md` and this changelog.
- **Key management**: `pnpm kek:rewrap` (batched, idempotent, resumable, `--dry-run`, `--tenant`), kept for a future key provider.
- **Shared rate limiting**: `RateLimitStore` port with in-memory and Redis adapters (`REDIS_URL`, `REDIS_KEY_PREFIX`,
  `REDIS_CONNECT_TIMEOUT_MS`, `REDIS_COMMAND_TIMEOUT_MS`), explicit fail-open/fail-closed policy per limiter, production
  warnings for a missing `REDIS_URL` and `TRUST_PROXY_HOPS=0`.
- **Durable AI job queue** in Postgres (migration `0013_ai_jobs.sql`): debounce by pushing `run_after`, `SKIP LOCKED` worker
  (`AI_WORKER_CONCURRENCY`, `AI_WORKER_POLL_MS`, `AI_JOB_MAX_ATTEMPTS`, `AI_JOB_LOCK_TIMEOUT_MS`, `AI_JOB_BACKOFF_*`),
  retries with backoff, dead-lettering with a staff alert, stale-lock recovery, graceful shutdown.
- **Observability**: pino JSON logs with central redaction, request ids (`X-Request-Id`, `error.requestId`), access log by route
  template, optional Sentry (`SENTRY_*`), Prometheus `GET /metrics` (`METRICS_TOKEN`), `GET /health/live` and `/health/ready`,
  graceful shutdown (`SHUTDOWN_TIMEOUT_MS`), fatal error handlers; migration `0014_migrations_readable.sql`.
- **Image uploads**: `POST /v1/stores/:storeId/uploads` (signed upload URLs; `StoragePort` with Supabase Storage and a development-only local adapter;
  JPEG/PNG/WebP/AVIF only, `UPLOAD_MAX_BYTES`, per-store rate limit), `GET|PUT /v1/dev-uploads/*` (development), env `STORAGE_PROVIDER`,
  `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `STORAGE_BUCKET`, `STORAGE_PUBLIC_BASE_URL`, `STORAGE_LOCAL_DIR`, `UPLOAD_MAX_BYTES`,
  `UPLOADS_PER_STORE_PER_MINUTE`. Product `imageUrls` and store `logoUrl` may reference our own storage only inside the caller's tenant prefix and for objects that exist.
  `pnpm run doctor` checks the Supabase bucket.
- **Shipment e-mails to buyers**: shipped / delivered / problem, per-store `notifyBuyersOnShipment` (default on; migration `0016`), once per (shipment, event) through the
  `notification_ledger` table (migration `0015`, tenant RLS), pt-BR templates, never fails the request.
- **Totals in lists**: `X-Total-Count` on `GET /products`, `/customers`, `/orders`, `/conversations`, `/order-requests` and the public product list (exposed to browsers by the public CORS).
- **OpenAPI of the dashboard API**: `GET /v1/openapi.json` (`ENABLE_ADMIN_OPENAPI`, off in production by default), drift tests, `pnpm openapi:export` / `pnpm openapi:check`
  and the committed `openapi/*.json`.
- `RateLimitedError` (HTTP 429 with `Retry-After`) for authenticated limits.
- **Storage hardening**: `pnpm storage:setup` (idempotent public bucket with size limit and MIME allowlist, `--dry-run`), `pnpm storage:sweep`
  (dry-run by default, `--apply`, `--older-than`), doctor checks the bucket's limits; migration `0017_products_system_read.sql`.
- **Carriers**: `CarrierGateway` port, `CarrierRegistry`, static catalog of 12 carriers + `outro`, `GET /v1/carriers`, optional `carrierCode` on shipments and
  tracking-code normalization/validation (`force`), derived `trackingUrl` (dashboard and public order page), shipment timeline (`shipment_events`,
  `GET|POST /v1/orders/:orderId/shipments/:shipmentId/events`, public `events`), `RecordCarrierEvents`, `POST /webhooks/carriers/:carrier`,
  optional `CarrierTrackingSync`, per-tenant carrier credentials in the vault; env `CARRIER_WEBHOOK_SECRETS`, `CARRIER_SYNC_INTERVAL_MS`,
  `CARRIER_SYNC_BATCH_SIZE`; migration `0018_carriers.sql`.
- `StoreSettings.notifyBuyersOnShipment`; list use cases return `Page<T>` (`items`, `total`) and repositories have `count()` methods.
- **Refunds** (migration `0019_refunds.sql`): `POST|GET /v1/orders/:orderId/refunds` (required `Idempotency-Key`, permission `orders:refund` for owner and admin), `refunds` table (tenant RLS),
  `orders.refunded_cents`, payment status `partially_refunded`/`refunded`, `PaymentGateway.refundCharge` (Pagar.me `DELETE /charges/{id}`), webhook reconciliation of
  `charge.refunded`/`charge.partial_canceled`, row-lock against over-refunds, boleto/off-gateway orders refunded manually (`"manual": true`), buyer e-mail `refund_succeeded` and store setting
  `notifyBuyersOnRefund`, public order `refund`, revenue-fee base net of refunds (no clawback of past invoices), error `refund_not_supported`.
- **Audit log** (migration `0020_audit_logs.sql`): append-only `audit_logs`, `AuditLogger` written in the audited transaction, `GET /v1/audit-logs` and CSV export (permission `audit:read`),
  route/action drift test, `pnpm audit:purge` (`AUDIT_RETENTION_DAYS`).
- **Platform admin API** (migration `0021_platform_admin.sql`): `/v1/admin/*` (overview, tenants, suspend/unsuspend, cross-tenant audit log, AI jobs, domains, fee periods) for platform admins (a Clerk role, see below); tenant suspension (`tenants.status`, error `tenant_suspended`) with narrow system-scope policies.
- `GET /v1/orders` items carry `refundedCents` (the detail already did), so lists can show refund badges and the net amount.
- `403 tenant_suspended` carries `error.details: { reason, suspendedAt }` (the admin's reason, scrubbed, one line, max 300 characters, shown to the tenant); the error body has an optional `details`.
- `GET /v1/admin/refunds?status=pending` (`X-Total-Count`) and `POST /v1/admin/refunds/:id/resolve` `{ outcome: 'succeeded' | 'failed', note }`: the supported way to close a refund stuck in `pending`
  for 15+ minutes (reads nothing from the gateway, updates the order totals under the order lock, never changes a finished refund, audited `admin.refund.resolved`).
- `X-Request-Id`, IP and user agent now travel with the request context to the audit trail.
- `pnpm run doctor` (`--json`, `--llm`): read-only diagnostics of a deployment (now also the Supabase Storage bucket).
- **Authenticated MCP server** (inside the API, OAuth through Clerk): AI clients (Claude, Cursor, VS Code) operate a company's shop at `/mcp` with the signed-in user's own role. 27 tools: reads (stores, products, orders with shipments and a read-only
  refund summary, customers, order requests, carriers, design) and writes (products, order status, shipments and tracking, customers, store settings and theme, order-request approve/reject); **no refunds, billing, team, domains or credentials**.
  Per-company opt-in `tenants.ai_access_enabled` (default **off**, owner-only `GET/PATCH /v1/tenants/:id/ai-access`, new permission `ai_access:manage`, audited `tenant.ai_access_changed`), global kill switch `MCP_ENABLED` (default false: `/mcp` and
  `/.well-known/oauth-protected-resource/mcp` answer 404), env `MCP_ENABLED`, `MCP_RESOURCE_URL`, `CLERK_PUBLISHABLE_KEY`, `MCP_REQUEST_TIMEOUT_MS`; migration `0022_mcp_ai_access.sql` (also adds the audit actor type `mcp`). Tools call the dashboard's
  application use cases directly (RLS, validation, plan limits, buyer e-mails and audit apply as in the dashboard); per user+company rate limits (reads 120/min, writes 30/min, writes fail closed); outputs with buyer-written text are labelled
  `untrusted`; structured per-call logs and `ponteguai_mcp_tool_*` metrics; `pnpm run doctor` check `mcp server` that prints the Clerk Dashboard steps; `McpTokenVerifier` port with a Clerk adapter (`authenticateRequest` with the resource as audience).
  Documented in the README ("Authenticated MCP (OAuth via Clerk)"); `scripts/mcp-e2e/` (test-only entrypoint and a full session).
- `UNVERSIONED_ROUTES` (one list for the routes outside `/v1`), `ListOrders` filters `paymentStatus`/`from`/`to` (used by the MCP `list_orders`), `RejectOrderRequest` accepts an optional `note` (kept in the audit summary), `GetOrderRequest`,
  `GetMe.listTenants`, `AuthenticateToken.forClerkUser`, doctor `hints` (multi-line instructions under a check).

### Changed

- **The language model goes through the Vercel AI Gateway by default**: `LLM_API_URL` defaults to `https://ai-gateway.vercel.sh/v1` and `LLM_MODEL` to `openai/gpt-4o-mini` (Gateway model ids are `provider/model`; a bare name such as `gpt-4o-mini` against the Gateway fails the boot with a clear message). Any other OpenAI-compatible endpoint (Gemini, OpenAI, OpenRouter) still works by setting `LLM_API_URL` and its own model names; per-agent models in the dashboard follow the same `provider/model` rule on the Gateway. Not verified: the design request's `response_format: json_object` and image inputs against each Gateway model (see the infra sandbox checklist, section 6).
- **`/v1/admin/*` is always mounted**: a signed-in user who is not a platform admin gets `404` (it was `403`, and `404` for everybody while the allowlist was empty); no session is `401` as before; an admin with `x-tenant-id` is still `400`.
- `GET /v1/billing` lists the plans from the database (active ones ordered by `sortOrder`, plus the tenant's own plan even when archived) with new `description` and `trialDays` fields; for the tenant's own plan `monthlyPriceCents` is the price it
  actually pays (grandfathered). Checkout accepts only an active, non-default plan with a current price and gives the plan's own trial days to a tenant that never had a subscription. The admin overview's MRR estimate uses the price each subscriber actually pays.
- Billing is enabled by `STRIPE_SECRET_KEY` (+ `STRIPE_WEBHOOK_SECRET` + `APP_URL`) only; `BILLING_PLANS` is no longer required.
- **Test orders are excluded from the platform fee base** (the Stripe revenue-percentage line), the dashboard revenue and live order counts (`GET /v1/dashboard/summary`: `orders.byStatus`/`awaitingShipment` are live-only, `orders.testOrders` counts the rest) and the admin GMV and order counts.
- `GET /v1/stores*` and the store create/update responses now include `paymentsMode`. `GET /v1/stores/:id/payment-credentials/:provider` and the save response include `mode`.
- The Pagar.me adapter decides sandbox vs production with the same `deriveCredentialMode` as the new store mode, so the two can never disagree.
- **Custom domains moved to Vercel** (migration `0023_vercel_domains.sql`): domain `provider` is now `vercel` (or `development` outside production without Vercel); domains that existed under the former providers go back to `pending`
  with a reason (they are not attached to the Vercel project yet: press verify, and tenants must update their DNS to the new records). **Removing a domain now detaches it from Vercel first** and keeps it listed if Vercel cannot be reached.
- `GET /v1/public/resolve` answers advisory CDN cache headers (`public, max-age=0, s-maxage=30, stale-while-revalidate=30` when found, `max-age=0, s-maxage=10` when not).
- The permission model has one owner-only permission, `ai_access:manage` (admins keep every other permission).
- Audit `actor_type` accepts `mcp` (`actor_id` = Clerk user id, `actor_label` = `<masked e-mail> via <client id>`, tool in the summary); `GET /v1/audit-logs?actorType=mcp` works.
- Modules `catalog`, `customers`, `orders`, `payments`, `storefront`, `tenancy`, `design` and `assistant` now export the use cases the MCP server calls; `IdentityModule` exports `GetMe`.
- New dependency `@modelcontextprotocol/sdk` (the lockfile was regenerated with pnpm 10 because the native pnpm 12 binary hangs on network access on the development machine: run `pnpm install` with your pnpm 12 to normalize it).
- Audit `changes` is now field-level `{ field: { before, after, truncated? } }` (updates: only changed fields, both sides; creates: `after`; deletes: `before`), plus `redactedFields` (names of
  changed personal/non-allowlisted fields); it replaces the earlier flat shape (`previousStatus`, `previousRole`, `fields`, plain values). Long `systemPrompt`/`description` keep no text.
- `POST /v1/orders/:orderId/shipments/:shipmentId/events` answers `422 business_rule_violation` (was `400`) for a well-formed `occurredAt` more than 5 minutes in the future; malformed stays `400`.
- The dashboard revenue summary and the revenue-fee base count `total - refunded` and ignore fully refunded orders.
- `HandlePagarmeWebhook`/`PagarmeGateway`: `ProviderOrder.charges[]` replaces `chargeStatuses`; `charge.refunded` is reconciled from the provider's canceled amounts; Pagar.me 4xx
  answers are `GatewayRejectedError` (still `gateway_error`, 502), 5xx and network errors stay plain `GatewayError`.
- Rate limiting: `AdminRateLimitGuard`, `WebhookRateLimitGuard`.
- The `KeyEncryptionKey` port receives the structured context (`tenantId`, `purpose`) instead of a pre-joined string; the stored
  format and the local KEK's authenticated data are unchanged, so existing ciphertexts still decrypt.
- Rate limiters are asynchronous and namespaced by name (counters are shared per limiter, not per module).
- Checkout, payment-link and AI design endpoints answer `503 service_unavailable` when the rate limit store is down.
- `SetConversationStatus` and `HandleEvolutionWebhook` enqueue through the durable `AiJobQueue` port inside their transaction.
- Reserved store slugs now include `internal`, `mcp` and `metrics`.
- `.env.example` lists the optional `*_SMTP_HOST` / `*_SMTP_PORT` overrides of Brevo, Mailjet and SendPulse.
- `pnpm db:migrate:prod`, `pnpm kek:rewrap:prod`, `pnpm doctor:prod` (compiled equivalents; the runtime image can migrate with
  `node dist/shared/infrastructure/persistence/migrate.js`).

### Removed

- **AWS KMS support** (`KEK_PROVIDER`, `AWS_KMS_KEY_ID`, `AWS_KMS_PREVIOUS_KEY_IDS`, `AWS_REGION`, `ALLOW_LOCAL_KEK` and the `@aws-sdk/client-kms` dependency): `MASTER_KEY` is the only key-encryption key and is required in production without an acknowledgement variable. If the old variables are still set, the API reports them as deprecated at boot and keeps starting.
- **`APP_VERSION` and `GIT_SHA`**: the release shown in logs, Sentry and the MCP server info is now the `version` of `package.json` (bump it per release; the MCP server info used to default to `1.0.0`). If still set, the API logs one deprecation warning each at boot and ignores them.
- **`BILLING_PLANS`, `BILLING_TRIAL_DAYS`** (plans and trials live in the database now; use `pnpm run billing:import-plans` once to load an old `BILLING_PLANS` value) and **`PLATFORM_ADMIN_USER_IDS`** (set `publicMetadata.role = "admin"` on the
  Clerk user instead). If still set, the API logs one deprecation warning each at boot, ignores them and never fails to start.
- **Cloudflare for SaaS** and the manual CNAME-check provisioner: `CloudflareDomainProvisioner`/`ManualDomainProvisioner`, `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ZONE_ID`, `DOMAIN_CNAME_TARGET` (and the `cdn.` target concept), the
  `cloudflare` doctor check and its tests; the `ponteguai_provider_call_duration_seconds` provider label `cloudflare` is now `vercel`.
- The Caddy on-demand TLS "ask" endpoint `GET /internal/domains/allowed`, `INTERNAL_API_TOKEN` and the unversioned `internal/*` route (nothing else used them).
- `StoreDomain.dnsRecords` (`{type, name, value}`) and `lastError` in the dashboard domain response: replaced by `dnsInstructions` and `statusReason`; providers `manual` and `cloudflare` (see Changed).
- **Platform subdomain stores** (`<slug>.<PLATFORM_DOMAIN>`): stores are reachable only at `<PLATFORM_DOMAIN>/<slug>` (and `www.`) or on a verified custom domain, so no wildcard DNS/certificate is needed.
  `GET /v1/public/resolve` answers `404` for any other host under the platform domain and `Storefront.mode` is now `custom_domain | path` (`subdomain` is gone from the OpenAPI);
  the Caddy "ask" (`/internal/domains/allowed`) approves only active custom domains; public CORS no longer allows `<slug>.<PLATFORM_DOMAIN>` (custom domains, `<PLATFORM_DOMAIN>`, `www.`,
  `allowedOrigins` and loopback stay). Adding the platform domain or a name under it as a custom domain is refused with a clearer validation message.
- CORS loopback is now exactly `localhost`, `127.0.0.1` and `[::1]` (any port); `<name>.localhost` origins are no longer allowed.
- The in-memory `DebouncedKeyedQueue` (replaced by the Postgres queue; `InMemoryAiJobQueue` remains as a test double).

### Initial import

Baseline import: multi-tenant API (identity, tenancy, catalog, customers, orders, payments, domains, storefront,
assistant, billing, design), PostgreSQL with forced row-level security, migrations 0001-0012.
