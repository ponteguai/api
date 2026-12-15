# ponteguai-api

Multi-tenant backend for catalogs, orders, shipments, public storefronts and WhatsApp sales agents
(NestJS, hexagonal architecture, PostgreSQL + Drizzle, Clerk for authentication).

Each tenant brings its own payment gateway credentials (Pagar.me): the platform never holds funds.

## Setup

```bash
pnpm install
cp .env.example .env        # set MASTER_KEY, CLERK_SECRET_KEY, CLERK_JWT_KEY, ...
pnpm infra:up               # Postgres + Redis (Docker)
pnpm db:migrate             # needs DATABASE_MIGRATION_URL
pnpm dev
```

Load the variables from `.env` into your shell (or process manager) before running.
Each project in this workspace has its own `.npmrc` pointing at the public registry.

## Scripts

| Script | Purpose |
|---|---|
| `pnpm test` | Unit tests (`node:test`). The database suite is skipped unless `TEST_DATABASE_URL` is set. |
| `TEST_DATABASE_URL=... pnpm test` | Also runs RLS, repository, queue and use-case tests against a migrated database, connected as the runtime role (not the owner). |
| `pnpm test:coverage` | Same tests with Node's built-in coverage: text table on the console and `coverage/lcov.info` (git-ignored). Minimum percentages are enforced only when `COVERAGE_MIN_LINES` / `COVERAGE_MIN_BRANCHES` / `COVERAGE_MIN_FUNCTIONS` are set (CI does). |
| `pnpm typecheck` / `pnpm build` | Type check / compile (also copies the SQL migrations next to the compiled code). |
| `pnpm lint` / `pnpm lint:fix` | ESLint 9 (flat config, type-aware typescript-eslint). |
| `pnpm db:migrate` | Applies `src/shared/infrastructure/persistence/migrations/*.sql` in order, each in one transaction, recorded in `migrations.applied`. Today that is **one baseline file, `0001_init.sql`** (the schema as of the first deployment, squashed from the migrations written during development); every later change is a new numbered file (`0002_...`) that is never edited afterwards. |
| `pnpm kek:rewrap` | Re-encrypts stored secrets with the current KEK (see [Key management](#key-management); kept for a future key provider). |
| `pnpm run credentials:backfill-mode` (+ `:prod`) | Repair tool: sets the test/live mode of stored Pagar.me credentials from their keys (the mode is normally set when a key is saved; `--dry-run`). See [Store test mode](#store-test-mode). |
| `pnpm run billing:import-plans -- --file plans.json` (+ `:prod`) | One-off load of an old `BILLING_PLANS` value into the plans tables (only for a deployment that ran before plans moved to the database); never creates Stripe objects; `--dry-run`, `--trial-days=N`. See [Billing](#billing-stripe-plans-in-the-database-subscription--revenue-fee). |
| `pnpm run doctor` | Read-only diagnostics of a deployment (see [Doctor](#doctor)). Note: `pnpm doctor` without `run` is pnpm's own built-in command and does not run ours. |
| `pnpm db:migrate:prod` / `pnpm kek:rewrap:prod` / `pnpm doctor:prod` | Same jobs from the compiled code (`node dist/...`): no `tsx` needed. The runtime image has no pnpm: call the `node dist/...` command directly (see [Docker](#docker)). |
| `pnpm openapi:export` / `pnpm openapi:check` | Writes `openapi/dashboard.json` and `openapi/public.json` / fails when the committed files are out of date (CI runs the check). |
| `pnpm storage:setup` / `pnpm storage:sweep` (+ `:prod`) | Create/update the Supabase bucket; find (and with `--apply` delete) unreferenced uploaded images. See [Supabase Storage setup](#supabase-storage-setup). |
| `pnpm audit:purge` (+ `:prod`) | Retention of the append-only audit log (owner role, dry run by default). See [Audit log](#audit-log). |
| `pnpm e2e:up` / `pnpm e2e` / `pnpm e2e:down` | End-to-end API contract suite (Playwright, no browser) against this API, a real Postgres and fakes of the third parties; also the shared backend of the storefront's and the dashboard's e2e. `pnpm e2e:typecheck` / `pnpm e2e:lint` check the suite. See [e2e/README.md](e2e/README.md). |
| `pnpm test:evals` | **AI evals** of the WhatsApp agent (`evals/`), core suite: the real prompt, tools and tool loop talking to a real model (`LLM_API_KEY`, `LLM_API_URL`, `LLM_MODEL` from `.env`; `EVAL_MODEL` picks another model) with an in-memory catalog, checkout and orders. It checks behaviours, not wording: looks the catalog up before quoting, never invents prices, registers a custom request and answers in the first person ("Aguarde que retorno com a cotação"), creates an order only after the customer confirms and shares the payment link verbatim, sends photos, reads the order status, hands complaints to a person, resists prompt injection, answers in the customer's language, stays on topic, no Markdown; then prints a **cost and latency table per case** and fails over the budgets `EVAL_MAX_P95_LATENCY_MS` and `EVAL_MAX_TOTAL_TOKENS_PER_CASE` (prices through `EVAL_PRICE_INPUT_PER_MTOK` / `EVAL_PRICE_OUTPUT_PER_MTOK`). Skipped without a key; costs a few cents (the gateway's rate limit is waited out); each case gets one retry because answers vary. `pnpm evals:typecheck` checks it. |
| `pnpm test:evals:full` | The core suite plus the **multi-turn conversations** and the **anonymised real transcripts** (`evals/transcripts/*.json`; `pnpm evals:export-transcript <conversationId>` writes one from the database, removing names, phones, e-mails, documents and links: review it before committing). Slower, about 20 minutes with a rate-limited gateway key, so CI runs it weekly and on demand, not on every release pull request. |

Reading the coverage report: the table lists `line %`, `branch %` and `funcs %` per file with the uncovered line ranges in
the last column; open `coverage/lcov.info` in any lcov viewer (VS Code "Coverage Gutters"). CI runs it twice: without a
database (`quality` job) and with one (`database` job) and uploads `coverage/` as an artifact each time.

## Development workflow and CI

`.github/workflows/ci.yml` runs on every push to `dev` and every pull request; on the `dev` → `main` Release PR only the version/CHANGELOG check runs, and a push to `main` is not built again (it is the code `dev` already passed; older runs of the same ref are cancelled,
permissions are read-only): **quality** (`pnpm install --frozen-lockfile`, typecheck, lint, unit tests with coverage
thresholds, and `pnpm openapi:check`: the committed `openapi/*.json` must match the code), **database** (a `postgres:16` service, roles created from `docker/initdb/01-roles.sql`, migrations as the
owner role, the whole suite as `platform_app`, coverage thresholds) and **docker** (builds the image without pushing and
smoke-tests that it refuses to start without configuration and runs as a non-root user), plus **e2e** (the end-to-end API contract suite in
`e2e/`: a `postgres:16` service, `pnpm e2e:up`, `pnpm e2e`, `pnpm e2e:down`; `e2e:typecheck` and `e2e:lint` run in **quality**, next to `evals:typecheck`). `ai-evals.yml` runs the [AI evals](#scripts) against a real model: the core suite (`pnpm test:evals`) on pull requests to `dev` that change the agent's prompt, tools or runtime, and the full suite (`pnpm test:evals:full`, with the multi-turn and transcript evals) every Monday and on demand (`workflow_dispatch`, optionally with a `model`); `ai-evals-release.yml` ("AI evals (release)") runs the core suite on every pull request to `main` and **fails** without the key, so it can be a required check of `main`; they need the repository secret `LLM_API_KEY` (an AI Gateway key; without it `ai-evals.yml` skips with a warning) and optionally the repository variable `EVAL_MODEL` (default in both workflows: `google/gemini-2.5-flash`, the model production uses). `codeql.yml` runs CodeQL for
JavaScript/TypeScript on pushes and pull requests to `dev` only (results in the job summary and the `codeql-results` artifact: uploading to the Security tab needs GitHub Code Security on a private repository); Dependabot proposes weekly grouped npm minor/patch updates plus GitHub
Actions and Docker updates. Action versions are pinned to major tags (Dependabot keeps them current); pin them to commit
SHAs if your policy requires it. Pull requests have no template: review them against the security checklist (RLS on new tables, authorized and
tenant-scoped endpoints, no secrets in logs).

### Docker

`Dockerfile` is multi-stage: dependencies and compilation stay in the build stages (`pnpm install --frozen-lockfile`);
the runtime image (`node:22-alpine`) carries production dependencies only (`pnpm install --frozen-lockfile --prod`), the
compiled code, `NODE_ENV=production`, a non-root `node` user, `tini` as PID 1 (signals reach Node, zombies are reaped) and a
`HEALTHCHECK` on `GET /health/live` (port 3001).

```bash
docker build -t ponteguai-api .
docker run --rm -p 3001:3001 --env-file .env ponteguai-api                              # the API (+ AI worker)
docker run --rm --env-file .env ponteguai-api node dist/shared/infrastructure/persistence/migrate.js   # migrations (DATABASE_MIGRATION_URL)
docker run --rm --env-file .env ponteguai-api node dist/cli/doctor.js                   # diagnostics
docker run --rm --env-file .env ponteguai-api node dist/cli/kek-rewrap.js --dry-run     # KEK rewrap (future key provider)
docker run --rm --env-file .env ponteguai-api node dist/cli/credentials-backfill-mode.js --dry-run   # test/live mode of stored gateway keys (repair tool)
docker run --rm --env-file .env ponteguai-api node dist/cli/audit-purge.js --dry-run   # audit log retention (owner role: DATABASE_MIGRATION_URL)
docker build --target build -t ponteguai-api-tools .                                    # + tsx and sources: `pnpm db:migrate`, `pnpm run doctor`
```

The runtime image ships the compiled migrator and every `.sql` migration (`dist/shared/infrastructure/persistence/migrations/`),
so it can migrate itself without dev tooling; run it as a one-off job with the **owner** role (`DATABASE_MIGRATION_URL`) before
starting the new version. The `build` stage is a supported target (the infra compose `migrate` and `tools` services use it).

The machine this project was written on has no Docker daemon, so the image itself was **not built here**: the Dockerfile
was validated statically and by reproducing its steps (frozen production install in a clean copy, compiled code boots and
serves `/health/live`, `/health/ready`). The real `docker build` runs in CI.

## Architecture

```
src/
  shared/
    domain/          errors, validation, roles and permissions
    application/     ports shared across modules (transaction runner, secret vault)
    infrastructure/  config, crypto (envelope encryption), persistence (Drizzle, RLS), http helpers
  modules/<module>/
    domain/          entities and rules, no framework imports
    application/     use cases + ports (repositories, gateways)
    infrastructure/  Drizzle adapters, external APIs, controllers
    <module>.module.ts   wiring
```

| Module | What it does |
|---|---|
| `identity` | Clerk authentication, users synced by webhook, memberships and roles, invitations. |
| `tenancy` | Stores (slug registry with redirects for former slugs). |
| `catalog`, `customers` | Products (retail/wholesale prices, images) and customers. |
| `orders` | Orders with several shipments each, item allocation, manual tracking. |
| `payments` | Tenant gateway credentials, Pagar.me payment links and webhooks. |
| `domains` | Custom domains through the storefront's Vercel project (Vercel for Platforms), the DNS instructions shown to tenants, public store resolution. |
| `storefront` | Per-store published catalog, quotes, checkout and order tracking for customers. |
| `assistant` | WhatsApp channels (Evolution API), AI agents with tools, conversations, order requests. |
| `billing` | Stripe subscriptions, plan limits and the revenue fee added to each renewal invoice. |
| `storage` | Signed image uploads (Supabase Storage, or a local folder in development) and the rules for which image URLs a tenant may save. |
| `audit` | The append-only audit log: who did what, when (written in the same transaction as the change), the tenant's `GET /audit-logs` and CSV export. |
| `admin` | The platform owner's back-office API (`/v1/admin`): tenants, global search, suspension and deletion, plans and plan grants, announcements, cross-tenant audit log, AI jobs, WhatsApp channels, AI usage, domains, fee periods, platform health. |
| `announcements` | Service notices (maintenance, new prices) e-mailed by platform admins to the companies' owners, and the background dispatcher that sends them in batches. |
| `mcp` | The authenticated MCP server at `/mcp`: AI clients (Claude, Cursor, VS Code) sign in with OAuth through Clerk and operate a company's shop with its role (see [Authenticated MCP](#authenticated-mcp-oauth-via-clerk)). |

### E-mail

Transactional e-mail goes through the `EmailSender` port. The adapter is the same idea as nheva's: **nodemailer over
SMTP with ordered failover** across Brevo, Mailjet, Resend, SendPulse and any generic SMTP server. Providers without
credentials are skipped, the order comes from `EMAIL_PROVIDERS`, and a provider that failed recently moves to the end of
the queue so an outage costs one timeout, not one per message. Sending never throws and never blocks a request:
notifications are fire and forget, and failures are only logged (without addresses).

| Message | When |
|---|---|
| Team invitation | `POST /team/invitations` (needs `APP_URL`; the token is also returned to the inviter) |
| Order confirmation | Online checkout, to the buyer when they gave an e-mail (once per order, not on idempotent retries). Test orders get `[TESTE] ` in the subject and a first line saying so (also on shipment and refund e-mails), see [Store test mode](#store-test-mode) |
| Staff alert | New online order, agent hand-over to a person, new off-catalog order request. Sent individually to each owner and admin |
| Announcement | A platform admin sends a service notice (`/v1/admin/announcements`) to the owners (or owners and admins) of the chosen companies, one e-mail per address, in the background (see [Platform admin](#platform-admin-back-office-api)) |

Subjects, names and headers are single-line sanitized, forbidden headers (`Bcc`, `To`, ...) are dropped, links are
limited to http(s), and all dynamic text is HTML-escaped.

### Authentication and authorization

- Clerk issues the session; the API verifies the JWT locally (`CLERK_JWT_KEY`) and checks the `azp` claim against
  `CLERK_AUTHORIZED_PARTIES`. Users are synced from `user.created/updated/deleted` webhooks (svix signature) and
  provisioned on first request if the webhook has not arrived yet. Deleting a Clerk user unlinks them from every tenant.
- Tenants and memberships live in this database (not in Clerk Organizations). Roles: `owner`, `admin`, `operator`,
  `support`, mapped to permissions in [access.ts](src/shared/domain/access.ts).
- Tenant routes need `Authorization: Bearer <session token>` and `x-tenant-id`; the role is read from the database on
  every request. Each route declares its permission with `@Permission(...)` (default `read`).
- Team: invite by e-mail (single-use token, stored hashed, 7 days), change roles, leave/remove. A tenant always keeps
  at least one owner, even under concurrent changes.

| Permission | owner | admin | operator | support |
|---|:-:|:-:|:-:|:-:|
| `read` (every GET of the tenant) | yes | yes | yes | yes |
| `catalog:write`, `customers:write`, `orders:write` | yes | yes | yes | no |
| `shipments:write`, `conversations:write` | yes | yes | yes | yes |
| `stores:manage`, `payments:manage`, `billing:manage`, `team:manage`, `channels:manage` | yes | yes | no | no |
| **`orders:refund`** (`POST /orders/:id/refunds`) | yes | yes | no | no |
| **`audit:read`** (`GET /audit-logs`, `/audit-logs/export`) | yes | yes | no | no |
| **`privacy:manage`** (`GET /customers/:id/export`, `POST /customers/:id/erase`: LGPD per customer) | yes | yes | no | no |
| **`ai_access:manage`** (`GET/PATCH /tenants/:id/ai-access`: lets AI clients act for the company) | yes | no | no | no |
| `platform_admin` (`/v1/admin/*`) | not a role: a Clerk user with `publicMetadata.role = "admin"` ([Platform admin](#platform-admin-back-office-api)), outside any tenant | | | |

A **suspended** tenant (see [Platform admin](#platform-admin-back-office-api)) gets `403 tenant_suspended` on every tenant route except `GET /billing`, with
`error.details: { reason, suspendedAt }`. The `reason` is the text the platform admin wrote when suspending: it is **shown to the tenant's members** (one line, secret-looking
text scrubbed, at most 300 characters), so admins must write it as a message to the customer; internal notes belong in your own tooling.

### Tenant isolation

- Every tenant table has `tenant_id`, **row-level security enabled and forced**, and a policy on `app_current_tenant()`.
- Each use case runs inside `TenantTransactionRunner.run(tenantId, ...)`, which sets `app.tenant_id` for the
  transaction. Without a scope, queries see nothing. `runAsUser` / `runAsSystem` exist for the few flows that cross
  tenants (listing one's own tenants, identity sync, resolving a store by host/slug, webhooks, order tokens) and are
  backed by explicit policies.
- Child tables reference parents with composite `(tenant_id, id)` foreign keys, so a row can never point at another
  tenant's data.
- The application must connect as a role that is **not** superuser and has **no BYPASSRLS** (`platform_app`).
  The owner role is only for migrations. A new tenant table must enable RLS in its migration; the integration test
  fails if a table with `tenant_id` lacks it.

### Secrets

Gateway secret keys use envelope encryption (AES-256-GCM): a random data key per secret, wrapped by a KEK, both bound to
`tenantId + purpose` as AAD. `KeyEncryptionKey` is a port; its only adapter is `LocalKeyEncryptionKey`, whose key comes from
`MASTER_KEY`. A KMS-backed key provider is not implemented; the port allows adding one later.
Webhook passwords and tokens are stored only as hashes. Checkout idempotency tokens use the same vault.

#### Key management

- `MASTER_KEY` (32 bytes, base64) is the only key-encryption key and is **required in every environment, production
  included**; `MASTER_KEY_ID` (default `local-1`) names it. It also derives the theme preview signing key.
- Ciphertexts record the id of the KEK that wrapped them (`v1.<kekId>....`). Decryption is routed by that id.
- **The key lives in the process environment.** Anyone who can read both the API's environment and the database can decrypt
  every tenant's gateway keys and webhook secrets. Protect the host and its `.env`, and keep a backup of `MASTER_KEY` apart
  from the database backups: losing it means losing every stored gateway key and webhook secret, and changing it without a
  migration makes the existing secrets unreadable.
- Failures: a wrong tenant/purpose or a corrupted blob is a `DecryptionError`; a key provider failure is a
  `KeyManagementError` (503 `key_service_unavailable`, reported to Sentry). Neither carries key material.
- The removed variables `KEK_PROVIDER`, `AWS_KMS_KEY_ID`, `AWS_KMS_PREVIOUS_KEY_IDS`, `AWS_REGION` and `ALLOW_LOCAL_KEK` are
  no longer read; if still set, the API reports them as deprecated at boot and keeps starting.
- `pnpm kek:rewrap` is kept for a future key provider: with a single key there is nothing to rewrap to.

### Versioning

Dashboard and public endpoints live under **`/v1`** (`API_PREFIX`; all paths in this README are relative to it). Operational
URLs configured elsewhere stay unversioned: `GET /health`, `/health/live`, `/health/ready`, `/webhooks/*` (Clerk,
Pagar.me, Evolution, Stripe), and so do `/mcp` and `/.well-known/oauth-protected-resource/mcp`
(their URLs are fixed by the OAuth discovery standard; see [Authenticated MCP](#authenticated-mcp-oauth-via-clerk)); they are listed once in `UNVERSIONED_ROUTES`. Breaking changes will ship under a new prefix.

### Rate limiting

All limiters (public reads, checkout/payment links, the CORS preflight lookup) count through one
`RateLimitStore` port: `consume(key, limit, windowMs)`, fixed windows, namespaced per limiter. Adapters: in memory (per
process) and **Redis** (`REDIS_URL`, `rediss://` for TLS, `REDIS_KEY_PREFIX`, connect/command timeouts; one atomic Lua
script does `INCR` + `PEXPIRE` and repairs a counter that lost its TTL, so a crash can never block a client forever).
The Redis client fails fast (no offline queue, one retry, bounded timeouts) and the store opens a circuit after 3 consecutive
failures for 5 s so an outage does not add a timeout to every request.

- **Multi-instance requires Redis.** Without `REDIS_URL` every replica counts on its own (a client gets `limit x replicas`).
  Production still boots, with a warning, because a single instance is a legitimate setup.
- **Client IP**: set `TRUST_PROXY_HOPS` to the number of proxies in front of the API (Express `trust proxy`); only the
  entries added by those hops are trusted, so a forged `X-Forwarded-For` prefix does not evade a limit. Production logs a
  warning when it is `0`: behind a load balancer every visitor would share one allowance.
- **Trusted frontend (the storefront on Vercel)**: the storefront's server-side calls (`/v1/public/*`) leave from Vercel's
  shared egress IPs, so without help every visitor of every store would share one allowance. Set `FRONTEND_TRUST_TOKEN`
  (at least 32 characters, the same secret in the storefront's server environment) and have the storefront send, **from its
  server only (never the browser)**:

  | Header | Value |
  |---|---|
  | `X-Frontend-Token` | the exact `FRONTEND_TRUST_TOKEN` |
  | `X-Client-Ip` | the visitor's IPv4 or IPv6 address (one address, no list or port) |

  Rules: the headers are honoured **only on `/v1/public/*`** and **only when the token matches** (timing-safe comparison):
  - token **and a valid `X-Client-Ip`**: the per-IP key of the public limiter, the checkout/payment-link limiter and the CORS
    preflight lookup is that address (canonicalised: IPv6 spellings and IPv4-mapped forms share one counter) instead of the connection's
    IP, so a visitor has the same allowance on a trusted and on a direct request;
  - token **without a valid `X-Client-Ip`** (missing, empty, malformed, a list): calls the storefront makes on no buyer's behalf (host
    resolution, cacheable catalog reads) all come from Vercel's shared egress IPs, so on the **public read limiter only** they are counted
    in one shared "trusted frontend" bucket (`public-frontend`, through the same `RateLimitStore`, so replicas share it; fails open like
    reads) with its own allowance, **`FRONTEND_RATE_LIMIT_PER_MINUTE`** (default **6000**, min 100, max 1000000), instead of the 120/min per-IP one.
    The checkout, payment-link, design-AI and other fail-closed limiters never use that bucket: for them a token without an IP falls back
    to the normal socket/proxy-IP key and their normal limits;
  - missing or wrong token (or no `FRONTEND_TRUST_TOKEN` configured): ignored silently, no error; the real socket/proxy IP is used and
    `X-Client-Ip` is **never** trusted without the token.

  The failure policies do not change (checkout still fails closed, reads still fail open). The headers are not in
  `Access-Control-Allow-Headers`, so browsers cannot send them cross-origin, and they are deliberately not part of the public
  OpenAPI contract. Treat the token like any server secret: whoever holds it can pick the IP that is counted and use the shared bucket.
- **When Redis is down** (explicit, per limiter): public read endpoints and the CORS preflight lookup **fail open** (they are
  cheap and cached; refusing them would take the storefront down with Redis). Checkout and payment-link
  endpoints **fail closed** (HTTP 503 `service_unavailable`, `Retry-After: 5`): they create orders or call a payment
  gateway, which an attacker could otherwise do without any counter. Store failures are logged at most once
  a minute per limiter (class name only, never connection details).

### Orders, shipments and payments

An order has several shipments; each allocates quantities of order items. Tracking code, carrier, estimate and contact
are set through `PATCH /orders/:id/shipments/:shipmentId`. Orders are locked (`SELECT ... FOR UPDATE`) while they
change, so concurrent requests cannot over-allocate. `GET /orders` returns customer and store names and supports
`status`, `storeId`, `customerId`, `q` (customer name or order reference) and `test` (`all` by default, `exclude` hides test orders, `only`
lists just them; `X-Total-Count` follows it). Orders carry `isTest` (see [Store test mode](#store-test-mode)).

#### Store test mode

A store whose Pagar.me credentials are a **sandbox key** is in *test mode*: its orders are flagged as test, never count as revenue
or toward the platform fee, and everything visible says so. Tenants only use production, so this is how they rehearse a purchase.

- **Credential mode.** When gateway credentials are saved (`PUT /stores/:id/payment-credentials/pagarme`) a non-secret `mode` is
  derived from the key and stored next to the encrypted secret (`payment_credentials.mode`): **`test` when the
  trimmed key starts with the lowercase `sk_test_`** (exactly what the Pagar.me adapter sends to the sandbox host), **`live` for
  anything else** (other letter cases, odd prefixes and unknown shapes are live). Saving again recomputes it. `GET`/`PUT` of the credentials
  return `mode` (`null` while not configured); the key is never returned. The audit entry `gateway_credentials.saved` records
  `mode: { before, after }`.
- **Existing credentials.** The migration cannot decrypt, so existing rows start as `live`. After deploying run
  `pnpm run credentials:backfill-mode` (`:prod` in the image: `node dist/cli/credentials-backfill-mode.js`; `--dry-run`, `--batch-size`, `--tenant`,
  `--after`): it decrypts each Pagar.me secret inside tenant-scoped transactions with the runtime role, sets the mode idempotently, never
  overwrites a row a tenant replaced meanwhile, and prints counts and row ids only. Orders already placed stay live.
- **Order flag.** `orders.is_test` is set once, at creation, from the store's **current** mode: a public checkout (and so the WhatsApp agent's
  `create_order`) is a test order when the mode is `test`. Orders without gateway credentials, **orders created by staff** (dashboard or MCP) and
  orders from approved order requests are always live: manual orders are operator-asserted. The flag never changes afterwards (switching keys does
  not rewrite history) and refunds follow the order.
- **Money.** The fee base, the dashboard revenue and live order counts, and the admin GMV (overview, per-tenant months) exclude test orders;
  `orders.testOrders` (dashboard), `orders.testLast7d` (admin overview) and `testOrders` (admin tenant detail, also per store with its `paymentsMode`) count
  them apart. The paid-at index was narrowed to live orders for these queries (`orders_tenant_paid_live_idx`) and a tiny one serves test orders.
- **Where it shows.** Dashboard: `isTest` on orders (list, detail, status changes), `paymentsMode` on stores, `mode` on credentials. Public API: `testMode` on
  `GET /public/stores/:slug`, `isTest` on the checkout answer and on `GET /public/orders/:token` (storefronts should show a clear "test mode" notice).
  Buyer e-mails of a test order (confirmation, shipment, refund) are still sent, because tenants need to see them, with the subject prefixed `[TESTE] ` and
  the first line `Este é um pedido de TESTE: a loja está em modo de teste e nenhum pagamento real foi cobrado.`; the staff alert of a new online test order is marked the same way.
  Authenticated MCP: `isTest` on orders, `paymentsMode` on stores and a `test` filter on `list_orders`.

`POST /orders/:id/payments/link` creates (or returns the still-valid) Pagar.me payment link using the tenant's own key.
Pagar.me webhooks (`POST /webhooks/pagarme/:storeId`, Basic auth credentials generated per store) are never trusted:
the order is re-read from Pagar.me with the tenant's key, and its status, store and amount must match before the order
is marked paid.

#### Refunds (Pagar.me, with the tenant's own key)

`POST /orders/:orderId/refunds` `{ "amountCents"?, "reason", "note"?, "manual"? }` with a **required `Idempotency-Key` header** (8-128 characters). Needs
`orders:refund` (owner, admin). `reason`: `customer_request | duplicate | fraud | out_of_stock | other`. Omit `amountCents` to refund everything still
refundable; several partial refunds are fine until the order total. `GET /orders/:orderId/refunds` lists them. Orders have `refundedCents`
(never above `totalCents`, enforced by a CHECK) and payments become `partially_refunded` / `refunded`.

- **How the money goes back** (checked against docs.pagar.me, "Cancelar cobranca"): `DELETE /core/v5/charges/{charge_id}` with `{ "amount": <cents> }` (and
  `reason: "4352"` for fraud, the documented code). Cards answer synchronously (`status: canceled`, `canceled_amount`, `last_transaction.status: refunded`); **Pix and
  boleto may answer `pending_refund`**: the refund stays `pending` (its amount is reserved) until the `charge.refunded` / `charge.partial_canceled` webhook confirms it.
  The webhook never trusts its payload: the order is re-read from Pagar.me and our refunds are brought in line with the **absolute canceled total** (idempotent, oldest
  pending first; money returned in the Pagar.me dashboard is recorded as an `external` refund).
- **Boleto and orders paid outside the gateway** cannot be refunded through the API (a boleto refund needs the payer's bank data): `422 refund_not_supported` with a message
  that says what to do. The operator refunds the buyer at their bank and records it with `"manual": true` (`source: "manual"`, no gateway call).
- **Concurrency and idempotency**: the order row is locked while the refund is validated and recorded as `pending` (so two requests can never refund more than was paid),
  the gateway is called **outside** any lock, and the outcome plus the order/payment update are one transaction. The same `Idempotency-Key` returns the same refund
  (`Idempotent-Replayed: true`, no second gateway call; a failed attempt replays the same error); the same key with another amount/reason is `409`.
- **Errors**: `400` bad input/missing key, `403` role, `404`, `409` key reused, `422 business_rule_violation` (unpaid, over-refund, nothing left, no Pagar.me credentials),
  `422 refund_not_supported`, `502 gateway_error` (rejected or unreachable; nothing was refunded and the order is intact; provider messages are truncated and keys scrubbed).
  If the cancellation call times out the charge is read back: money moved = `succeeded`, not moved = `failed`, unreadable = stays `pending` for the webhook.
- **Stuck `pending` refunds** (the webhook never came): a platform admin lists them with `GET /v1/admin/refunds?status=pending` (`X-Total-Count`, oldest first, `resolvable: true` after
  15 minutes) and closes each one with `POST /v1/admin/refunds/:id/resolve` `{ "outcome": "succeeded" | "failed", "note" }` after checking the Pagar.me dashboard by hand (**nothing is
  read from the gateway**). `succeeded` updates `orders.refunded_cents` and the payment status in one transaction under the order lock and e-mails the buyer; `failed` frees the reserved amount
  (`failureCode: admin_resolved`, the note becomes `failureMessage`). Only `pending` refunds older than 15 minutes move, once: a finished refund is never changed (same outcome = unchanged replay,
  `Idempotent-Replayed: true`; the opposite = `409`; too young or over the order total = `422`). Audited as `admin.refund.resolved` (actor `platform_admin`) in the tenant's trail. If the gateway later
  reports money that was resolved as `failed`, the webhook reconciler records it as an `external` refund (the gateway's truth wins; nothing terminal is rewritten).
- **Side effects**: the buyer gets one `refund_succeeded` e-mail (via the notification ledger; store setting `notifyBuyersOnRefund`, default `true`, in `GET/PATCH /stores/:id`) and, when the store turned on `notifyBuyersWhatsappOnRefund` (default `false`), one WhatsApp message (ledger kind `refund_whatsapp`; see *Buyer WhatsApp notifications*);
  the public order page (`GET /public/orders/:token`) carries `refund: { status: pending|partial|full, refundedCents, pendingCents }` and payment status
  `partially_refunded|refunded`; every step is in the audit log (`order.refund.requested|succeeded|failed`).
- **Revenue fee**: the base is `sum(total_cents - refunded_cents)` of orders paid in the window, excluding cancelled and fully refunded orders (the dashboard summary uses
  the same rule). A refund issued **after** a renewal invoice is **not** clawed back: the fee ledger (`billing_fee_periods`) keeps what was invoiced.

### Carriers and shipment tracking

Operators still type the carrier, tracking code and estimate by hand (`PATCH /orders/:id/shipments/:shipmentId`), but the
architecture is ready for real carrier integrations without touching a use case.

- **Catalog** (`orders/domain/carrier-catalog.ts`, pure data): Correios, Jadlog, Loggi, Total Express, Azul Cargo, Braspress,
  Rapidão Cometa, Jamef, Mercado Envios, DHL, FedEx, UPS and `outro`. Each entry has a tracking-link template, a landing page,
  a tracking-code regular expression and whether the code is upper-cased. `GET /v1/carriers` lists them for the UI
  (`code`, `displayName`, `trackingUrlTemplate`, `landingPageUrl`, `codePattern`, `codeExample`, `capabilities`).
- **`carrierCode`** (optional) next to the free-text `carrier`. Sending a `carrierCode` fills the name when none is
  typed. A free-text name that exactly matches a known carrier (accent/case-insensitive, e.g. "Sedex") is treated as that carrier.
- **Tracking code rules**: on write, the code is normalized (spaces removed, upper-cased where the carrier uses capitals) and checked
  against the carrier's format. A wrong format is a `400` that shows an example; `"force": true` saves it anyway (formats vary).
  Free-text carriers and `outro` are never validated.
- **`trackingUrl`** is derived (never stored) from the catalog and returned in dashboard shipments and the public order page.
- **Timeline** (`shipment_events`, tenant RLS): every status change writes an event; `POST .../shipments/:id/events` adds a manual
  note (`visibleToBuyer`, default `true`; `false` = internal) and `GET .../events` lists them. An `occurredAt` that is not an ISO 8601 date-time is `400`; a well-formed one more than
  5 minutes in the future is `422 business_rule_violation` (a domain rule, like the other "valid but not allowed" cases). The public order page includes
  `shipments[].events` (newest first; only `occurredAt`, `status`, `description`, `location`, and only buyer-visible ones).
- **Link verification** (opened with `curl` while building this; `urlVerified` in the catalog): Correios, Jadlog (redirects to a captcha
  page that keeps `cte`), Loggi, FedEx and UPS keep the code in the link. **Not verified**: DHL (timed out), Total Express, Azul Cargo,
  Braspress, Rapidão Cometa, Jamef and Mercado Envios do not expose a documented deep link, so they have `trackingUrlTemplate: null` and
  only a landing page (the buyer sees the code, no link). Re-check them (and the code formats) before relying on them.

#### How to add a carrier integration

1. **Catalog**: add (or adjust) the carrier in `carrier-catalog.ts`: `code` (`[a-z0-9_]{2,30}`), `trackingUrlTemplate`, `codePattern`.
2. **Gateway**: create `orders/infrastructure/<carrier>.gateway.ts` extending `CatalogCarrier` and implement the optional capabilities
   of `CarrierGateway`:
   - `parseWebhook(headers, rawBody, secrets)`: verify the carrier's signature over the **raw** body with `secrets` (throw
     `UnauthenticatedError` when it does not verify) and return `{ trackingCode, events[] }`, each event with a stable `externalId`,
     `occurredAt`, our `status` (`posted | in_transit | delivered | failed`, or `null` for plain information), `description`,
     `location` and optionally the carrier's `raw` payload (stored redacted and size-capped);
   - `fetchTrackingEvents(trackingCode, credentials)`: poll the carrier's API with the tenant's own credentials and return the same events.
3. **Register** it in `orders.module.ts`: add it to the list given to `CarrierRegistry` (see `CARRIER_REGISTRY`).
4. **Webhook secrets**: set `CARRIER_WEBHOOK_SECRETS='{"<code>":{"signingSecret":"..."}}'`; the carrier calls
   `POST /webhooks/carriers/<code>` (unversioned, rate limited, `404` for unknown carriers or gateways without `parseWebhook`, `401` when the
   signature does not verify).
5. **Polling** (optional): store each tenant's API key with `SaveCarrierCredentials` (encrypted in `payment_credentials` with provider
   `carrier:<code>`, purpose-bound like the Pagar.me key; there is no HTTP endpoint or UI yet). `CarrierTrackingSync` runs every
   `CARRIER_SYNC_INTERVAL_MS` (default 5 min, `0` = off) and only when some registered gateway implements `fetchTrackingEvents`; it polls
   shipments in `posted`/`in_transit` in batches of `CARRIER_SYNC_BATCH_SIZE` and claims each shipment atomically (one UPDATE) so several instances never poll
   the same parcel in the same interval. Shipments of tenants without credentials are skipped.
6. **Tests**: copy `application/testing/fake-carrier-gateway.ts` (signed webhook + polling), `carrier-events.test.ts` and
   `carrier-webhook.http.test.ts`; they prove webhook → events → status → buyer e-mail, dedupe, no regression, `401` and `404`.

`RecordCarrierEvents` is the single entry point for both flows: it stores events deduplicated by `(shipment, externalId)`, then moves the
shipment forward to the newest status they imply, **never backwards** (a late "in transit" cannot undo "delivered"; delivered/cancelled
shipments are frozen), through the same buyer e-mail path (and `notification_ledger`) as a manual change.

### Catalog, customers, stores and the dashboard

Products and customers have full CRUD (`GET/PATCH /products/:id`, `/customers/:id`, search with `q`, products filter by
`active`); editing a product never changes past orders (names and prices are copied into the order). Stores carry a
public profile and settings (`PATCH /stores/:id`): description, logo (https, or an uploaded image: see [Image uploads](#image-uploads)),
brand color (`#rrggbb`), contact e-mail and phone (public; the e-mail is also the **Reply-To** of the order confirmation and
shipment e-mails buyers receive, which are sent under the store's name), status (`active`/`suspended`), `externalFrontendUrl` (the store's
own frontend, its main address), `allowedOrigins` (at most 3 origins that are "also allowed", only with a main address) and
`notifyBuyersOnShipment` (default `true`, see [Shipment e-mails](#shipment-e-mails-to-buyers)). `GET /dashboard/summary` feeds the home
screen (live orders by status, revenue today / month / previous month in the São Paulo calendar, pending order requests,
conversations waiting for staff, and `orders.testOrders`: test orders are counted apart, see [Store test mode](#store-test-mode)).
Store responses (`GET /stores`, `GET /stores/:id`, `POST`/`PATCH`) carry `paymentsMode`: `test`, `live` or `none`.

#### Totals in lists (`X-Total-Count`)

The paginated lists (`GET /products`, `/customers`, `/orders`, `/conversations`, `/order-requests` and the public
`GET /public/stores/:slug/products`) keep answering a **plain array** and add the response header **`X-Total-Count`**: the
number of rows that match the filters (`q`, `status`, ...) ignoring `limit` and `offset`, counted in the same transaction as the page.
On `/v1/public/*` the header is listed in `Access-Control-Expose-Headers`, so scripts on a store's own domain can read it. Team members,
invitations, stores, agents and channels are not paginated and have no total.

#### Image uploads

`POST /stores/:storeId/uploads` (permission `catalog:write`) body `{ "contentType", "sizeBytes", "purpose": "product"|"logo"|"banner" }`
answers `201 { uploadUrl, method: "PUT", headers, publicUrl, expiresAt, maxBytes }`. The browser then `PUT`s the file **straight
to `uploadUrl`** with exactly those `headers` (file bytes never pass through this API), and saves `publicUrl` in a product's
`imageUrls` or the store's `logoUrl`.

- **Allowlist**: JPEG, PNG, WebP and AVIF. SVG (scripts), GIF and everything else are refused. Size cap `UPLOAD_MAX_BYTES` (default 5 MB).
- **Keys** are `<tenant>/<store>/<purpose>/<uuid>.<ext>`: random, unguessable, one prefix per tenant. The store must belong to the
  caller's tenant (404 otherwise). Tickets are rate limited per store (`UPLOADS_PER_STORE_PER_MINUTE`, default 30; 429 with
  `Retry-After`; if the counter store is down this limiter fails open). `503` when no storage is configured.
- **Referencing images**: `imageUrls` / `logoUrl` still accept any `https` URL. A URL that points at **our storage** must in
  addition be a key under the **caller's tenant prefix** and the object must exist: another tenant's image, odd shapes
  (`..`, other extensions, query strings) and objects that were never uploaded are refused with 400. Only images that are new to
  the record are checked, so an old image that was deleted never blocks an unrelated edit.
- **Providers** (`STORAGE_PROVIDER`, default `supabase` when `SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY` are set, else `none`):
  - `supabase`: Storage REST API with the service role key (server side only): `POST /storage/v1/object/upload/sign/<bucket>/<key>` returns the
    signed upload URL (valid 2 hours; raw `PUT` with `Content-Type` and a one-year `Cache-Control`), objects are checked/deleted with `HEAD`/`DELETE /object/<bucket>/<key>`. Create the bucket
    (`STORAGE_BUCKET`, default `ponteguai-public`) as **public** with `allowed_mime_types` = the four image types and `file_size_limit` = `UPLOAD_MAX_BYTES`:
    a signed upload URL fixes the object path but not its type or size, so the bucket is what enforces them (`pnpm run doctor` checks it).
    Allow the storage host in the storefront's
    image configuration (`IMAGE_OPTIMIZE_HOSTS` / `next.config` `images.remotePatterns`).
  - `local` (development only, refused when `NODE_ENV=production`): files are written to `STORAGE_LOCAL_DIR` (`./.uploads`, git-ignored) and the
    upload target and the public file route are `PUT|GET /v1/dev-uploads/<key>`, with an HMAC-signed, 10-minute grant bound to key, type and size; the
    bytes must match the declared image type; files are served with `nosniff` and a locked-down CSP. Those routes answer 404 when another provider is active.
- No per-plan storage quota: the `EntitlementChecker` counts rows and monthly AI usage (see [Billing](#billing-stripe-plans-in-the-database-subscription--revenue-fee)), but storage usage is not tracked per tenant yet
  (that needs an object inventory). The per-store ticket rate limit and the size cap are the guards for now.

#### Shipment e-mails to buyers

When a shipment changes status through `PATCH /orders/:id/shipments/:shipmentId`, the buyer (the order's customer, when they have an e-mail)
gets a pt-BR e-mail, **after** the change is saved and without ever delaying or failing the request:

| Shipment status | E-mail |
|---|---|
| `posted` or `in_transit` (whichever comes first) | "Seu pedido ... foi enviado": items, carrier, tracking code, estimated delivery and, for Correios, a tracking link |
| `delivered` | "Pedido ... entregue" |
| `failed` | "Problema na entrega do pedido ..." (the store is also the Reply-To) |
| `pending`, `cancelled` | nothing |

There is no "out for delivery" status in the model, so there is no such e-mail. Rules: sent with the multi-provider e-mail service under the **store's name** and
with the store's contact e-mail as **Reply-To** (same identity as the order confirmation); one e-mail per (shipment, event) (the table `notification_ledger`, migration
`0015`, has a unique key and tenant RLS, so a repeated request or two instances never double-send); delivery is **at most once** (a crash between claiming and sending
loses that e-mail, it is never repeated); opt out per store with `notifyBuyersOnShipment: false` (the skip is recorded); orders without a buyer e-mail are recorded as skipped. HTML is
escaped, nothing the buyer typed reaches a header, and logs never contain addresses. The tracking link only exists for Correios (by carrier name or code shape): the buyer's
order page needs the order token, which is stored hashed and cannot be recovered, so it is not included.

#### OpenAPI of the dashboard API

`GET /v1/openapi.json` serves an OpenAPI 3.1 document of the whole authenticated API: security schemes (Clerk bearer + `x-tenant-id`), the error model,
the `X-Total-Count` header, request bodies (generated from the same zod schemas the controllers validate with), responses, and per operation the `x-required-permission`
the guard enforces (read from the controllers' decorators). Paths, methods, permissions and status codes come from the controllers' metadata, so they cannot drift;
`dashboard/infrastructure/admin-openapi.ts` holds the summaries and response shapes and **a test fails when a route has no entry, an entry has no route, a new
controller is neither documented nor on the exclusion list, or a documented status differs from the real one**.
It is on outside production and **off in production** unless `ENABLE_ADMIN_OPENAPI=true`. `pnpm openapi:export` writes `openapi/dashboard.json` and
`openapi/public.json` (deterministic, no server URL); commit them. A test and the CI step `pnpm openapi:check` fail when the committed files are stale.

### Analytics: funnel by agent

`GET /v1/analytics/agents?from=YYYY-MM-DD&to=YYYY-MM-DD&storeId=<uuid>` (permission `read`, never cached) answers "which agent turns conversations into paid orders". `from` and `to` are São Paulo calendar days, both included; without them the period is the last 30 days ending today, and it may span at most 366 days. `storeId` (optional) keeps only the conversations of that store's channels. The answer is `{ from, to, agents: [...], total }`, one row per agent (`agentId`, `name` and the counters below); `total` sums them. Conversations of channels without an agent (or whose agent was deleted) come together as `agentId: null`, name `Sem agente`. Agents without conversations nor replies in the period are not listed.

The funnel follows a **cohort**: the conversations **started** in the period (`conversations.created_at`). What happens to them later (an answer, an order, a payment) counts even after the period ends, so recent periods keep growing.

| Counter | Definition |
| --- | --- |
| `conversations` | Conversations started in the period. |
| `answered` | ...with at least one outgoing message from the agent (`direction = 'out'`, `sender = 'agent'`). |
| `handedOff` | ...whose status is `human` now, **or** in which a staff member wrote at least once (`sender = 'staff'`), even if the agent took it back. It is not a subset of `answered`: a person may answer first. |
| `customRequests` | Custom order requests (`order_requests`, any status) linked to those conversations; counts requests, not conversations. |
| `quotesApproved` | ...of which approved (they became orders with `source = 'quote'`). |
| `orders` | Orders with `conversation_id` of those conversations (the agent's orders and approved quotes), **excluding test orders and cancelled orders**. Storefront orders are never attributed. |
| `paidOrders` | ...with `paid_at` set. |
| `revenueCents` / `refundedCents` | Sum of `total_cents - refunded_cents` / of `refunded_cents` of the paid orders. |
| `aiReplies` | Outgoing messages from the agent sent **in the period** (whenever the conversation started), per the channel's agent. |

It runs as one SQL statement inside the tenant transaction (row-level security applies), aggregating with `FILTER`. An order loses its attribution when its conversation is deleted (`conversation_id` is set to null, e.g. by an LGPD erasure).

### Public storefront (no authentication, rate limited)

`GET /public/resolve` (host/slug -> store), `GET /public/stores/:slug` (profile), `GET /public/stores/:slug/products[/:id]`
(`?q=` name or brand, `?brand=`, repeatable `?tag=`; brand and text search ignore case and accents, so `lancome` finds
"Lancôme"), `GET /public/stores/:slug/facets` (brands and tags of the published
products, with counts), `GET /public/postal-codes/:cep` (street, neighborhood, city and state of a CEP to prefill address
forms: BrasilAPI with ViaCEP as fallback, cached in memory), `POST .../quote`, `POST .../checkout` (server-side prices, `Idempotency-Key` supported), `GET /public/orders/:token`,
`POST /public/orders/:token/payment-link`. Prices always come from the store's published catalog; the customer's order
token is shown once and stored hashed. Staff can issue a new one with `POST /orders/:id/share-link`. A store in
[test mode](#store-test-mode) says so: the profile has `testMode: true`, and the checkout answer and the order page carry `isTest`.
Stores **without a payment gateway** take orders too: the profile, the checkout answer and the order page have
`onlinePayments: false`, checkout creates the order (`pending_payment`) without trying a payment link (`paymentIssue: "not_available"`),
the buyer e-mail says the store will send the payment instructions and the team alert says to arrange the payment with the buyer.
Storefronts then label the button "Fazer pedido" and show the order as under review instead of "Pagar".

Stores are reachable **only** at `https://<PLATFORM_DOMAIN>/<slug>` (also `www.`; path mode) or on a tenant's own verified custom
domain. There are no `<slug>.<PLATFORM_DOMAIN>` stores, so no wildcard DNS or certificate is needed: `GET /public/resolve`
answers 404 for any other host under the platform domain, and tenants cannot add the platform domain or anything under it as a
custom domain (`400 validation_error`). Custom domains are served by the storefront's Vercel project: see [Custom domains
(Vercel)](#custom-domains-vercel).

`GET /public/resolve` is meant to be called by the storefront's server and carries advisory CDN cache headers: a found store
answers `Cache-Control: public, max-age=0, s-maxage=30, stale-while-revalidate=30`, a miss (404) `max-age=0, s-maxage=10`
(a freshly activated domain shows up within seconds; the storefront also keeps its own data cache). The answer depends only
on the `host` and `slug` **query** parameters, which are part of every CDN's default cache key, so one tenant's answer can
never be served for another host; errors (400, 429) carry no cache directive. Calls from the storefront's server carry no buyer IP,
so they use the shared trusted-frontend allowance described under [Rate limiting](#rate-limiting) (`FRONTEND_RATE_LIMIT_PER_MINUTE`).

**Cloudflare in front of the API (optional).** Cloudflare does not cache JSON responses by default, so the `s-maxage` on
`/v1/public/resolve` has no effect at its edge until you add a Cache Rule (eligible for cache, respect origin `Cache-Control`, for the
path `/v1/public/resolve`; the cache key already includes the query string). It is not required: the storefront's own caching and
the trusted-frontend allowance are enough.

**For store frontends (and AI tools that generate them).** `GET /v1/public/openapi.json` describes the whole public API
(a test fails if a public route is missing from it). `/v1/public/*` answers CORS per store: a browser page may call a
store's API from that store's verified (active) custom domains, `<PLATFORM_DOMAIN>` and `www.<PLATFORM_DOMAIN>`, the store's
`externalFrontendUrl` and up to 3 origins the owner lists in `allowedOrigins` (a frontend hosted elsewhere, e.g. a `*.vercel.app` preview: those are **never**
allowed implicitly, only when set) and `localhost`/`127.0.0.1`; other origins get no CORS headers (no credentials are ever involved).
Server-to-server calls (the storefront's server on Vercel) send no `Origin` and need no CORS. Rate limits are per client
IP: browsers are counted by their own IP, and the storefront's server vouches for the visitor's IP with the
[trusted frontend headers](#rate-limiting). The separate `ponteguai-mcp` project exposes this
contract and the real catalog to AI assistants.

### Custom domains (Vercel)

Hosting model: the **frontends** (storefront, dashboard, docs) run on Vercel, the API and the public MCP on a VPS, and Cloudflare
keeps DNS, e-mail routing and the proxy in front of the API. The storefront's Vercel project holds **every tenant domain**
(Vercel for Platforms): this API adds, verifies and removes them through Vercel's REST API (plain `fetch`, no SDK), and Vercel
issues and renews the certificates once the tenant has set their DNS.

| Variable | Meaning |
|---|---|
| `VERCEL_API_TOKEN` | Vercel access token with access to the project (sent as `Authorization: Bearer`; never logged or returned) |
| `VERCEL_PROJECT_ID` | The storefront project (id or name) that holds the tenant domains |
| `VERCEL_TEAM_ID` | Optional: the team that owns the project (`teamId` query parameter) |

`VERCEL_API_TOKEN` and `VERCEL_PROJECT_ID` are set together or not at all (the API refuses to boot otherwise; `VERCEL_TEAM_ID`
needs them). Without them **outside production** the `development` adapter is used (nothing is registered anywhere:
adding leaves the domain `pending` and the next `verify` marks it `active`, which is also how a test or an e2e stack activates a
domain; the e2e stack redirects `api.vercel.com` to a fake Vercel server to exercise the real adapter instead, `modules/domains/infrastructure/testing/fake-vercel.ts` is one).
In production without them custom domains answer `422` ("not enabled on this deployment").

**Domain response** (`GET /stores/:storeId/domains`, `POST /stores/:storeId/domains` -> 201, `POST .../domains/:domainId/verify`):

```json
{
  "id": "uuid", "tenantId": "uuid", "storeId": "uuid", "hostname": "loja.cliente.com.br",
  "status": "pending",
  "statusReason": "DNS for loja.cliente.com.br does not point to the store yet: add the record below (it can take a while to propagate)",
  "provider": "vercel", "providerId": "loja.cliente.com.br",
  "dnsInstructions": [
    { "type": "CNAME", "host": "loja.cliente.com.br", "value": "cname.vercel-dns.com", "purpose": "Points the subdomain to your store" }
  ],
  "verifiedAt": null, "createdAt": "...", "updatedAt": "..."
}
```

- `status`: `pending` (DNS not configured yet, or ownership verification required), `active` (Vercel verified it **and** reports it
  not misconfigured: only active domains resolve a store, pass CORS and show up as `customDomain`), `failed` (Vercel refused it:
  invalid name, or held by another project of the account; `dnsInstructions` is empty and `statusReason` says why, in fixed
  sanitized wording; delete it or press verify to try again). `statusReason` is `null` once active.
- `dnsInstructions` (`type` `CNAME` | `A` | `TXT`, `host` = the full record name, `value`, `purpose`) come from Vercel's recommended
  records for that hostname: a **subdomain** gets a `CNAME` to the target Vercel returns (rank 1), an **apex** gets the `A` record(s) it
  returns, and while a hostname is in use on another Vercel account a **`TXT`** ownership challenge (`_vercel.<apex>`) is listed first.
  Vercel's documented defaults (`cname.vercel-dns.com`, `76.76.21.21`) are used only when it recommends nothing. They are refreshed by add and
  verify and stored; the list call does not contact Vercel. Dashboards should show them and offer "verify" until `active`.
- **Add** is idempotent (a hostname already in our Vercel project just returns its state). Vercel limits domain additions
  (~100/hour per team): a `429` from Vercel is answered as `429 rate_limited` with `Retry-After`; an unreachable or erroring Vercel is
  `502 gateway_error` (timeouts are 10 s); rejected platform credentials are `502` with a "contact support" message (never the token or Vercel's raw reply).
- **Verify** re-reads the state, triggers Vercel's ownership verification when a TXT challenge is pending, and re-attaches a hostname Vercel
  lost. **Remove** detaches the hostname from the Vercel project **first** (already absent counts as removed) and only then deletes the row: if
  Vercel cannot be reached the domain stays listed and the call can be repeated, so nothing lingers on Vercel for another tenant to inherit.
- Limits: at most 5 domains per store; hostnames are globally unique; the platform domain and its subdomains are refused.
- Migration `0023` moves the provider constraint to `vercel`/`development` and puts domains that existed under the former providers back to
  `pending` (not yet attached to the Vercel project, so they stop resolving) with a reason asking the tenant to press verify. The new CNAME target
  differs from the old one, so tenants must update their DNS: announce it before deploying.
- **Doctor**: `pnpm run doctor` checks the token (`GET /v2/user`), the project, the number of configured domains and warns when the
  plan is Hobby (non-commercial use, domain limits); it is skipped when Vercel is not configured.

### Store design (theme)

Each store can have a **theme**: a validated set of design tokens and presets (palette, font pair, radius, density, header /
hero / product grid / card / footer styles, hero texts, home sections, about and benefits). It is deliberately structured
data, not generated HTML or CSS, so a model's output can never inject markup or scripts into a shared storefront: unknown
fields, values outside the allowed lists and markup in texts are rejected, and text colors are corrected to WCAG AA.

- `GET/PUT /stores/:id/theme` (`{theme}`; `null` restores the default look), exposed to storefronts as `theme` on
  `GET /public/stores/:slug`. An outdated stored theme is ignored on read.
- `POST /stores/:id/theme/preview` signs a 30-minute token (HMAC derived from `MASTER_KEY`, bound to the store) that
  carries an unsaved theme; the storefront opens `?preview=<token>` and resolves it with
  `GET /public/stores/:slug/theme-preview?token=`, so the dashboard can show live previews without storing drafts.
- There is no AI design generation. An owner who wants a fully custom look hands the dashboard's copyable prompt to their own
  AI tool (ChatGPT, Claude, Lovable, ...), which builds a frontend through the public MCP server (`ponteguai-mcp`) against the
  public API; the frontend's address is set as the store's `externalFrontendUrl` (its main address; `allowedOrigins` holds up to 3 more that may also call the API).

### Buyer WhatsApp notifications

Next to the buyer e-mails, a store can send **WhatsApp messages to its buyers**: three opt-in switches in `GET/PATCH /stores/:id`, all `false` by default — `notifyBuyersWhatsappOnOrder` (order received, with the payment link when there is one), `notifyBuyersWhatsappOnShipment` (shipped / delivered / problem, with the tracking code and link) and `notifyBuyersWhatsappOnRefund`.

- The message goes to the order customer's `phone` (`toWhatsappNumber`: digits with country code; a bare 10-11 digit number is Brazilian; unusable numbers are skipped) through the store's **connected channel** (`ChannelBuyerWhatsapp`: a plain WhatsApp number before the official Cloud API, oldest first). Without a connected channel nothing is sent. The text is fixed (`whatsapp-templates.ts`, plain text, test orders say so first) and is **not** stored as a conversation message.
- **Once per event**: shipments and refunds use the notification ledger under their own kinds (`shipment_status_whatsapp`, `refund_whatsapp`), apart from the e-mail ones, with the outcomes `sent`, `failed` (not retried), `skipped_no_phone` and `skipped_no_channel`; a store with the switch off leaves no ledger row. The order-received message is sent once, when the order is created (a retried checkout with the same `Idempotency-Key` does not send it again).
- Fire and forget like the e-mails: a failure is logged without the number or the text and never fails the request.
- The sending lives in `MessagingModule` (channels, the Evolution gateway, the instances' credentials, `BUYER_WHATSAPP`), imported by the assistant, orders, payments and storefront modules, so notifying a buyer needs no module cycle.

#### Payment reminders

A fourth opt-in switch, `notifyBuyersWhatsappOnUnpaid` (`false` by default), makes the API remind the buyer of an order that is still waiting for its payment. A job in the payments module (`RemindUnpaidOrders`, started and stopped with the application) looks for due reminders every `PAYMENT_REMINDER_INTERVAL_SECONDS`.

- **Who**: orders that are `pending_payment`, not test orders (`is_test`), at most 72 hours old, whose store has the switch on, whose customer has a phone `toWhatsappNumber` can read (and is not erased), and whose latest payment (not canceled) has a `checkout_url`. The message (`payment-reminder-template.ts`) carries the reference, store, total and that link.
- **When** (constants exported by `payment-reminders.ts`): reminder 1 two hours after the order was created, reminder 2 after 24 hours (shorter and more direct). Only the latest due reminder is sent (an order that was never reminded and is already a day old gets just the second), the second keeps at least 6 hours from the first, and it is not sent when the first found the link expired. At most **20 reminders per run and process** are sent, so a backlog (an outage, a store that just turned the switch on) never floods a number or the channel; the rest waits for the next run. The scan looks at the 500 newest eligible orders.
- **Once per order and reminder**: the ledger (`kind = payment_reminder_whatsapp`, subject = the order id, event = `reminder_1` / `reminder_2`) is claimed with insert-on-conflict in the transaction that re-reads the order, so several API replicas never send the same reminder twice. Outcomes: `sent`, `failed`, `skipped_paid` (the order is no longer pending when re-read), `skipped_expired` (`payments.expires_at` is in the past), `skipped_no_phone`, `skipped_no_channel`; none is retried. A store with the switch off leaves no ledger row. Migration `0012_payment_reminder_events.sql` lets the ledger accept the two events.
- **Settings**: `PAYMENT_REMINDER_INTERVAL_SECONDS` (default 600, 60-3600). The job always runs (each store opts in with `notifyBuyersWhatsappOnUnpaid`) but does nothing without `EVOLUTION_API_URL` and `EVOLUTION_API_KEY`. It reads orders and stores across tenants in the system scope, then handles each order inside its own tenant's transaction.
- **Abandoned carts are deliberately not reminded about**: a cart lives in the buyer's browser and nothing about it reaches the server, so there is nobody to write to until an order exists.

### Order reviews

After delivery the buyer rates the order (1 to 5 stars, optional comment up to 1000 characters; one review per order, rating again replaces it). Only the store owner reads reviews (`GET /v1/reviews`, `GET /v1/reviews/summary`); there is no public list. An order can be rated once a shipment is delivered or the order is completed, never when cancelled.

- **Two ways in**: the tracking token (`/v1/public/orders/{token}/review`) and a signed code (`/v1/public/reviews/{code}`). The order access token is stored only as a hash, so the notifications cannot rebuild the tracking link; the code is `<orderId>.<signature>` (HMAC of the order id with a key derived from `MASTER_KEY`) and only allows rating that one order.
- **Requests** (`RequestOrderReviews`, `reviews` module): a job every `REVIEW_REQUEST_INTERVAL_SECONDS` (default 900, 60-3600) asks 24 hours after delivery and reminds once at about 4 days (at least 2 days after the request), up to 14 days after delivery, at most 20 sends per run. Store switches: `notifyBuyersReviewEmail` (default on), `notifyBuyersReviewWhatsapp` (default off; needs a connected channel and a phone). Test, cancelled, erased and already rated orders are skipped. Once per order, event and channel through the ledger (`review_request`, `review_request_whatsapp`; events `review_request`, `review_reminder`; extra outcomes `skipped_no_link`, `skipped_reviewed`). The link uses the store's external front-end, else its active custom domain, else `https://<PLATFORM_DOMAIN>/<slug>`, followed by `/avaliar/<code>`.
- **LGPD**: the customer export includes the review; erasing a customer removes the comment and keeps the stars; deleting a company deletes its reviews. Migration `0014_order_reviews.sql`.

### WhatsApp agents

Channels run on an Evolution API deployment (Baileys or the official Cloud API); the API creates the instance and
registers its own webhook with a per-channel secret. With Evolution's own global key (`EVOLUTION_API_KEY`) instances are
named `ch-<id>`. On a **shared Evolution behind a gatekeeper** (project keys), set `EVOLUTION_INSTANCE_PREFIX` (e.g.
`ponteguai-`) and use the project key as `EVOLUTION_API_KEY`: instances are created, connected and deleted through
`<EVOLUTION_API_URL>/gatekeeper` and named `<prefix><id>`; the instance's own token (returned at creation, never exposed) is
stored encrypted in `channels.instance_token_ciphertext`) and used to set the webhook, read the state and
send messages. `doctor` proves the project key with an instance that does not exist. Agents have a custom prompt, a model, a temperature and a list of
enabled tools (`search_catalog`, `quote_cart`, `create_order`, `get_order_status`, `request_custom_order`,
`handoff_to_human`).

- The platform rules always precede the tenant's prompt, and tools are bound to one tenant, store and contact: the model
  only supplies products, quantities and free text, and can never reach another customer's data.
- Tool results are not kept between customer messages, so `quote_cart` and `create_order` also accept a product **name** when it
  identifies exactly one published product (same name ignoring case, accents and spacing, or the only search match);
  otherwise they answer with the candidates (`productId`, name, price) for the model to pick. `search_catalog` returns the
  brand and the number of photos; agents with `search_catalog` also get `send_product_photos`, which sends every photo of up to
  5 products as WhatsApp images right after the reply, grouped by product with name and price on the first (20 photos per reply
  at most; a photo the gateway cannot deliver goes as a link). Replies are converted to
  WhatsApp formatting (Markdown bullets, bold and headings).
- Orders from the catalog go through the same checkout as the web store. Items outside the catalog become **order
  requests**; staff price and approve them (`POST /order-requests/:id/approve`), which creates the real order (`orders.source`
  `quote`, with `orders.conversation_id`; orders the agent creates carry `source` `agent` and the conversation too). With
  `notifyCustomer` (default `true`) the customer then gets the quote on WhatsApp in the same conversation (`WhatsappQuoteNotifier`:
  items, total and a Pagar.me payment link when the store has one; the response's `customerNotification` is `sent`, `no_channel`,
  `failed` or `skipped`, and a failure never undoes the order). The message is stored as an agent message so the agent has it in
  context when the customer answers.
- **Hand-off alerts.** When the agent calls `handoff_to_human` (optional `summary`: what the customer wants and what was
  already settled), `HandoffAlerter` e-mails owners and admins the reason, the summary and the last six messages, and, when the
  store has `handoffAlertPhone`, sends the same by WhatsApp through the store's channel. It runs after the turn's transaction commits
  and never breaks the turn.
- A person answering (`POST /conversations/:id/messages`) takes the conversation over; `PATCH /conversations/:id`
  hands it back. Limits: 30 agent replies per conversation per hour, then it is handed to a person.
- Replies are produced asynchronously by a **durable Postgres queue** (`ai_jobs`). The inbound webhook stores
  the message and enqueues the turn **in the same transaction**, so a restart can never lose it. At most one job is queued per
  conversation (partial unique index); every further message pushes its `run_after` forward by `AI_DEBOUNCE_MS` (debounce,
  capped at 2 minutes after the first message). A worker started with the API (`AI_WORKER_CONCURRENCY`, `AI_WORKER_POLL_MS`
  with jitter) claims due jobs with `FOR UPDATE SKIP LOCKED`, never runs two jobs of one conversation at once, and a message
  that arrives during a turn queues the next one. A failed turn is retried with exponential backoff and jitter
  (`AI_JOB_BACKOFF_*`; at least about a minute after a rate-limit refusal from the model, since providers count per minute) up to
  `AI_JOB_MAX_ATTEMPTS`, then becomes `dead`: the store's staff are alerted once by e-mail and, if the customer's last message is
  still unanswered, the customer gets "Vou chamar um atendente…" and the conversation is handed to a person.
  `running` jobs refresh their lock while they work; if a worker crashes, another recovers the job once the lock is older than
  `AI_JOB_LOCK_TIMEOUT_MS` (a job that keeps killing its worker still ends dead). Status `failed` marks an attempt that gave way
  to a newer queued job of the same conversation. Delivery is at-least-once: a crash between sending the reply and recording it
  can repeat a turn. Finished jobs are purged after 7 days (dead ones after 30). On shutdown the worker stops claiming and
  waits for jobs in flight. Several API replicas (and `AI_WORKER_CONCURRENCY=0` API-only replicas) work together without
  further infrastructure. Queue depth, age and attempt outcomes are exported as metrics.

### Billing (Stripe): plans in the database, subscription + revenue fee

Tenants pay the platform through Stripe (`billing` module, off unless `STRIPE_SECRET_KEY` + `STRIPE_WEBHOOK_SECRET` + `APP_URL` are set). **The plans live in the
database** (tables `billing_plans` and `billing_plan_prices`) and are managed by the **platform admin** through `/v1/admin/billing/plans` (see
[Platform admin](#platform-admin-back-office-api)); the former `BILLING_PLANS` and `BILLING_TRIAL_DAYS` variables are gone (if still set, the API logs one warning at boot and
ignores them). A plan has a `key` (immutable slug, also what `subscriptions.plan_key` stores), name, description, the **fee** (`feeBps`), five **limits** (see below; `null` =
unlimited), **trial days** (the trial of a tenant's *first* subscription), `sortOrder`, a status (`active | archived`) and its **prices**. Exactly one plan is the **default**
(seeded by the migration as `default` / "Padrão": fee 0, unlimited, trial 0): it applies to every tenant without an entitled subscription, never has a price and can be edited but
never created, archived or deleted. The fee is added to the renewal invoice of a **subscription**, so a tenant on the default plan (no subscription, no invoice) is never charged
it: give the default plan restrictive limits instead (it is what a tenant falls back to after a trial or a cancellation). Tenants' subscriptions themselves stay in Stripe (Checkout and the Billing Portal). This is separate from the tenants' own Pagar.me keys: the
platform never touches its tenants' sales money. Without Stripe configured nothing changes: no limits are enforced and every tenant behaves as on an unlimited plan.

- **The five limits** (every key must be sent on create and update, so an omission can never mean "unlimited"):

  | Key | Counts | Enforced when |
  |---|---|---|
  | `stores`, `members` | rows that exist (members include pending invitations) | creating a store, inviting a member |
  | `channels` | WhatsApp numbers (channels) that exist | creating a channel |
  | `agents` | AI agents that exist | creating an agent |
  | `aiRepliesPerMonth` | messages the AI agents sent (outgoing `agent` messages) in the calendar month | before each AI turn |
  | `designRunsPerMonth` | AI design generations that returned suggestions (`design_runs`) in the calendar month | before each design suggestion |

  The monthly ones count the **calendar month in Brazil (UTC-3)**: they start over at 00:00 on the 1st, whatever the subscription's renewal day. When a tenant is out of
  `aiRepliesPerMonth`, the agent does not call the model: it tells the customer a person will continue, **hands the conversation to a human** (`status = human`) and the staff gets
  the usual "atendimento humano necessário" e-mail with the reason; a person can still answer from the dashboard. Staff can put the conversation back to `ai`, but until the
  next month (or a plan with more replies) it will hand off again.

- **Prices and grandfathering.** Stripe prices are immutable, so a price change creates a **new Stripe price** on the plan's product and **retires** the old one (`billing_plan_prices.status =
  retired`, also deactivated in Stripe). A plan has at most one `current` price; the retired ones stay attached to it. **Subscribers keep the price they have** (grandfathered) and still
  resolve to their plan through it (the subscription remembers its `stripe_price_id`; rows that predate the plans tables count at the plan's oldest price until their next Stripe
  sync). New checkouts always use the current price. The estimated MRR in the admin overview uses the price each subscriber actually pays.
- **When an edit applies.** `feeBps` is read from the plan **when the renewal invoice is created** (`invoice.created`, or at the final settlement), so an edit applies from the **next
  renewal invoice of every subscriber** (the change is not retroactive: revenue already earned is billed at the rate in force when the invoice is created). **Limits** apply at once to
  *new additions* and nothing is ever deleted: a plan lowered below current usage only blocks new stores, members, channels and agents (and further AI use this month). `trialDays` applies to first subscriptions started after the edit.
  **Archiving** hides a plan from new subscribers and refuses it at checkout, but its existing subscribers keep it (fee, limits, price). Plans are never hard-deleted.
- **Cache.** Plans are read through a `PlanCatalog` with a **30 s in-memory cache** that is invalidated by every write made *on the same instance*. With several API instances another
  instance can serve a stale plan for up to 30 s (it matters only for limits and the list shown to tenants: the fee is always re-read from the database when an invoice is created, and
  a Stripe price unknown to the cache is looked up again once).
- `GET /billing` (plans, current plan, usage, fee accumulated so far), `POST /billing/checkout {planKey}` (Stripe Checkout URL), `POST /billing/portal` (Stripe Billing Portal: card,
  plan change, cancellation), `GET /billing/fees` (history). All need `billing:manage` (owner/admin). Redirect URLs are built from `APP_URL`, never taken from the request.
  `GET /billing` lists the **active** plans ordered by `sortOrder` (key, name, description, `monthlyPriceCents`, `feeBps`, `limits`, `trialDays`, `purchasable`) plus the tenant's own plan
  even when archived; for the tenant's own plan `monthlyPriceCents` is the price it actually pays. Checkout accepts only an **active, non-default plan with a current price**
  (400 otherwise) and gives the plan's trial days only to a tenant that never had a Stripe subscription.
- **The fee rides on the renewal.** The subscription renews on its Stripe anchor (started May 15 → every 15th). When
  Stripe creates the renewal invoice (`invoice.created`, still a draft), the API adds one line to it: the plan's `feeBps`
  of the revenue earned since the previous renewal. The customer is charged once, on the renewal date, with two lines
  (subscription + fee). The first invoice has no fee; the fee for a period is billed on the renewal that closes it.
  Stripe waits for the webhook response before finalizing the invoice, so a healthy endpoint is part of billing.
- **Revenue** = sum of `total_cents - refunded_cents` of **live** orders (`orders.is_test = false`) with `paid_at` inside the
  window, excluding cancelled orders and orders with a refunded payment. Orders marked paid manually count too
  (self-reported): set `feeBps` knowing that. **Test orders never enter the fee base** (see [Store test mode](#store-test-mode)):
  a store whose Pagar.me key is a sandbox key places test orders, so tenants can rehearse a purchase without paying the platform
  fee on it; a period whose only paid orders are test orders is waived like any other zero-revenue period. The same exclusion applies
  to the dashboard revenue figures and the admin GMV.
- Every fee is recorded in `billing_fee_periods` keyed by the Stripe invoice (also the Stripe idempotency key), so
  retries and redeliveries never charge twice. If an invoice can no longer be edited, nothing is recorded and that
  window is included in the next renewal. When the subscription ends, the remaining period is billed on its own
  invoice. The fee uses the plan in force when the invoice is created; fees are charged in BRL only.
- Webhooks (`POST /webhooks/stripe`) are verified with the signing secret, and state is always re-read from Stripe, so
  late or out-of-order events cannot move a subscription backwards. Processing is transactional: a failure rolls
  back and Stripe retries.
- **Limits** are enforced when creating stores, WhatsApp channels and AI agents and inviting members
  (HTTP 402 `plan_limit_reached`; pending invitations hold a seat), and before each AI reply (see *The five limits*). `GET /billing` returns
  `usage` (`stores`, `members`, `channels`, `agents`, `aiReplies`) and `monthlyPeriod` (`start`, `end`: the month the monthly counters belong to). `past_due` keeps the paid plan while Stripe retries the card; after cancellation the tenant
  falls back to the default plan, and nothing is deleted: only new additions are blocked.
- **Plan grants (no Stripe).** The platform admin can **grant** a tenant a plan without payment (courtesy, partnership, test companies) with a required `reason` and an
  optional expiry (`POST /v1/admin/tenants/:id/plan-grant`, table `plan_grants`, see [Platform admin](#platform-admin-back-office-api)). **Precedence of "the plan a tenant gets right
  now"** (limits, AI replies allowance, `GET /billing`): an **active grant** (not revoked, started, not expired) **wins**, even over a bigger paid plan, then an entitled
  Stripe subscription, then the default plan. Only an active, non-default plan can be granted; a grant whose plan is archived later keeps serving the tenant. A new grant replaces the
  current one; expiring or revoking it drops the tenant back to its subscription or the default plan (nothing deleted, only new additions blocked). A grant **never touches Stripe**: a
  tenant that also has a subscription keeps being billed for it, with **its subscription plan's** `feeBps`; a granted tenant without a subscription has no Stripe invoice, so **no revenue
  fee is collected**. `GET /billing` says where the plan comes from (`planSource`: `grant | subscription | default`) and, for a grant, `grant: { planKey, startsAt, expiresAt }` (the
  reason and the admin stay internal).
- **Stripe setup**: a webhook endpoint with the events listed in `.env.example`, and the Billing Portal enabled (plan switching, cancellation). You do **not** create prices by hand
  any more: `POST /v1/admin/billing/plans` with `monthlyPriceCents` creates the Stripe Product and a monthly BRL Price itself (idempotency keys derived from the plan id and the
  amount), or adopts an existing price you give as `stripePriceId` after checking it (active, recurring monthly, BRL; the amount is read from Stripe). A price change adds the new
  price to the default Billing Portal configuration's allowed subscription updates when it can (`portalSync: "done"`); if there is no default configuration with plan switching enabled,
  or Stripe refuses, the response says `portalSync: "manual"` and you add it in the Stripe Dashboard (Billing > Customer portal > Subscriptions > Customers can switch plans).
  Without Stripe configured the admin can still edit the default plan, but paid plans and price changes answer `422 billing_not_configured`.
- **Moving from `BILLING_PLANS`.** Save the old value to a file and run `pnpm run billing:import-plans -- --file plans.json [--dry-run] [--trial-days=14]` (compiled:
  `node dist/cli/billing-import-plans.js ...`) once, after `db:migrate`: the paid plans are inserted with their existing Stripe prices (**nothing is created in Stripe**; the prices are
  validated against Stripe when `STRIPE_SECRET_KEY` is set), the plan with `stripePriceId: null` fills the seeded default plan while that is still untouched, and `--trial-days`
  replaces `BILLING_TRIAL_DAYS`. It is idempotent by plan key: plans that already exist are never overwritten, so an admin's later edits survive a rerun. Existing subscriptions keep
  working: they resolve to the imported plans through their Stripe price. Run it **before** the new version serves traffic, otherwise tenants on a paid plan are treated as being on the default plan until it runs.
- `pnpm run doctor` checks the plans: exactly one default plan, a WARN while the default plan is still fee 0 + unlimited, every current price exists in Stripe (active, monthly, BRL,
  same amount as the database), and lists retired prices and archived plans that still have subscribers as information.

## Authenticated MCP (OAuth via Clerk)

AI clients (Claude, Cursor, VS Code, ...) can **operate a shop** through an MCP server that lives inside this API at **`/mcp`** (Streamable HTTP, stateless). The user signs in **from the AI client** with
OAuth through Clerk and acts with **their own role** in their company. The read-only public server in `ponteguai-mcp` is a different thing (storefront contract for building frontends) and is unchanged.

```
AI client ──OAuth (Clerk, consent in the browser)──> access token (aud = MCP_RESOURCE_URL, scope profile)
    │  POST /mcp  Authorization: Bearer <token>
    ▼
McpController (outside /v1, no Clerk session, no x-tenant-id)
  host check → CORS (any origin, bearer only) → McpTokenVerifier (port; Clerk adapter) → local user → one MCP Server per request
    ▼  tool call
McpToolService: validate input → company from the user's CURRENT memberships → rate limit → suspended? → AI access on? → role has the permission?
    ▼
the same application use cases as the dashboard, inside the same TenantTransactionRunner scopes
(RLS, validation, plan limits, buyer e-mails and audit apply exactly as in the dashboard)
```

### Turning it on

1. **Environment**: `MCP_ENABLED=true`, `MCP_RESOURCE_URL=https://<api host>/mcp` (https in production, path exactly `/mcp`, no query), `CLERK_PUBLISHABLE_KEY` (same Clerk instance as `CLERK_SECRET_KEY`; not a secret),
   optional `MCP_REQUEST_TIMEOUT_MS` (30 s). `MCP_ENABLED` defaults to **false**: then `/mcp` and `/.well-known/oauth-protected-resource/mcp` answer **404**. Validation is in `env.ts`; `pnpm run doctor` has an `mcp server` check that
   validates the URL, DNS and Clerk's OAuth metadata and **prints the exact Dashboard steps** (no secrets).
2. **Clerk Dashboard**: *Agents → MCP servers* → add the **full MCP URL** (`MCP_RESOURCE_URL`); turn **"Include Audience"** on (tokens then carry `aud` = that URL: the API rejects any token that does not); clients send the `resource`
   parameter (RFC 8707; current MCP clients do); set the OAuth **refresh-token grace period to 30 s**. Cloud connectors and the Dashboard checks call the URL from the internet, so it must be a **public HTTPS** address.
3. **Infra**: route `/mcp` and `/.well-known/oauth-protected-resource/mcp` of the API host **unmodified** (same path, `Host` header preserved, no extra auth layer, no response buffering that breaks JSON); set `TRUST_PROXY_HOPS`.
4. **Each company opts in**: `tenants.ai_access_enabled` is **false** by default. The **owner** turns it on in the dashboard (`GET/PATCH /v1/tenants/:id/ai-access`, permission `ai_access:manage`, owner only, audited
   `tenant.ai_access_changed`). While it is off every tool except `whoami` / `list_tenants` answers `ai_access_disabled` ("AI access is disabled for this company; the owner can enable it in the dashboard").

Why not `@clerk/mcp-tools`: it is ESM-only (this app compiles to CommonJS with `moduleResolution: node10`, so its types do not resolve and `require(esm)` needs Node >= 22.12), reads `CLERK_PUBLISHABLE_KEY` from `process.env` for its metadata
and logs with `console.error` (bypassing the log redaction). The behaviour it documents is implemented here on `@clerk/backend`'s `authenticateRequest({ acceptsToken: 'oauth_token', audience: MCP_RESOURCE_URL })` plus RFC 9728
metadata, behind the `McpTokenVerifier` port (so tests swap a fake provider; **there is no environment switch that disables authentication**).

### Connecting a client

| Client | How |
|---|---|
| **Claude** (claude.ai / Desktop) | Settings → Connectors → *Add custom connector* → name `Ponteguai`, URL `https://<api host>/mcp` → sign in with your Ponteguai (Clerk) account when asked. Claude Code: `claude mcp add --transport http ponteguai https://<api host>/mcp`. |
| **Cursor** | `.cursor/mcp.json` (or `~/.cursor/mcp.json`): `{ "mcpServers": { "ponteguai": { "url": "https://<api host>/mcp" } } }`, then *Connect* in Cursor's MCP settings. |
| **VS Code** | `.vscode/mcp.json`: `{ "servers": { "ponteguai": { "type": "http", "url": "https://<api host>/mcp" } } }`, then *Start* the server and sign in. |
| stdio-only clients | `npx -y mcp-remote https://<api host>/mcp` as the stdio command (e.g. `"command": "npx", "args": ["-y", "mcp-remote", "https://<api host>/mcp"]`). **Third-party bridge: the user's responsibility, not tested here.** |

The dashboard is expected to show an owner-only *AI access* switch and a "Conectar IA" page with these instructions and `mcp.url` from `GET /v1/tenants/:id/ai-access`.

### Which company a call acts in

The token identifies a **user**, never a company (companies are rows in `tenants`/`memberships`, not Clerk organizations). Every company tool takes an optional `tenantId`. It is resolved on **every call** from the user's current memberships in the
database (never from token claims): exactly one company → used implicitly; several → `tenant_required` listing them (`list_tenants`); none → `no_company`; an id that is not the user's own is `tenant_not_found`, indistinguishable from one
that does not exist. Role changes and removals take effect on the next call. A suspended company answers `tenant_suspended` (with the platform's reason, like the dashboard).

### Tools

Hints: **R** read-only, **D** destructive/irreversible (clients should confirm), **I** idempotent, **W** talks to the outside world (buyer e-mail). Tools marked **U** return text written by buyers or third parties (`untrusted: true` + notice; see the threat model).

| Tool | Permission | Hints | What |
|---|---|---|---|
| `whoami`, `list_tenants` | none (works with AI access off) | R I | the user, their companies, roles and AI-access state |
| `list_stores`, `get_store`, `get_theme` | `read` | R I | stores (with `paymentsMode`: `test` / `live` / `none`), profile/settings, saved design + allowed theme values |
| `list_products`, `get_product` | `read` | R I | catalog (filters: text, brand, tags, status, store; paged with totals) |
| `list_catalog_facets` | `read` | R I | brands and tags in use, with product counts |
| `list_orders`, `get_order` | `read` | R I U | orders with `isTest` (status, payment status, store, customer, text, `test` = `all`/`exclude`/`only`, period); detail with shipments + timeline, payments and a **read-only** refund summary |
| `list_customers`, `get_customer` | `read` | R I U | customers |
| `list_order_requests`, `get_order_request` | `read` | R I U | off-catalog requests proposed by the WhatsApp agents |
| `list_carriers` | `read` | R I | carrier codes, tracking-code examples |
| `preview_theme` | `stores:manage` | R I | signed 30-minute link that shows an unsaved design on the storefront (nothing saved) |
| `create_product` | `catalog:write` | | create an active product (optional brand and tags; SKU generated from the name when omitted) |
| `update_product` | `catalog:write` | I | change fields (brand, tags included) |
| `set_product_active` | `catalog:write` | I | deactivate/activate (**no hard delete**) |
| `update_order_status` | `orders:write` | **D** I | `paid` (manual) or `cancelled` (irreversible); the status machine decides |
| `create_shipment` | `shipments:write` | U | allocate order items to a shipment |
| `update_shipment` | `shipments:write` | I **W** U | carrier, tracking code (format validated, `force` overrides), estimate, status (e-mails the buyer once per event) |
| `add_shipment_event` | `orders:write` | U | timeline note (`visibleToBuyer`) |
| `update_customer` | `customers:write` | I U | name, phone, e-mail, kind |
| `update_store_settings` | `stores:manage` | I | name, description, logo, brand color, contact, buyer-notification switches, `externalFrontendUrl`, `allowedOrigins` (not status/slug/domains) |
| `update_theme` | `stores:manage` | **D** I | publish a structured theme (strict zod + contrast rules) or `null` to remove it |
| `approve_order_request` | `orders:write` | **D** | price every item and create the order |
| `reject_order_request` | `orders:write` | **D** | turn a request down (+ optional note, kept in the audit trail) |

**Deliberately not available**: refunds (money movement), billing/checkout/portal, team members and invitations, domains, payment/carrier credentials, uploads, the AI-access switch itself, audit export, platform admin, hard deletes.
Inputs are strict zod schemas with a description on every field (unknown fields are rejected); outputs are text **plus** `structuredContent`, small and paged (`limit` 1-50, default 20, `total`, `hasMore`), without tenant ids or any secret.
No write tool has an `idempotencyKey`: none of the underlying use cases has one (refunds, which do, are not exposed). A repeated `create_*` call creates again (or fails with `conflict` on a duplicate sku).

**Role matrix** (the dashboard's, reused: `shared/domain/access.ts`; the audit/refund/billing/team/payments/channels permissions are not reachable at all):

| Permission | owner | admin | operator | support |
|---|:-:|:-:|:-:|:-:|
| `read` tools | yes | yes | yes | yes |
| `catalog:write`, `customers:write`, `orders:write` tools | yes | yes | yes | no |
| `shipments:write` tools (`create_shipment`, `update_shipment`) | yes | yes | yes | yes |
| `stores:manage` tools (`update_store_settings`, `update_theme`, `preview_theme`) | yes | yes | no | no |

Errors are `isError: true` with `structuredContent: { error: { code, message, details? } }`; codes: `invalid_input`, `unknown_tool`, `no_company`, `tenant_required`, `tenant_not_found`, `forbidden`, `ai_access_disabled`, `tenant_suspended`, `rate_limited`,
`validation_error`, `not_found`, `conflict`, `business_rule_violation`, `plan_limit_reached`, `service_unavailable`, `response_too_large`, `internal_error` (generic: nothing from the original error reaches the client).
**Limits**: per user **and** company, reads 120/min and writes 30/min through the shared `RateLimitStore` (writes fail **closed** when Redis is down, reads fail open); a per-IP ceiling (600/min) in front of authentication; answers over 60,000 characters are
refused (`response_too_large`); request bodies use the API's 256 kB parser limit; a request that takes longer than `MCP_REQUEST_TIMEOUT_MS` gets a 504 (a tool that was already running may still complete: check before retrying).

**HTTP details**: unauthenticated or invalid token → `401` + `WWW-Authenticate: Bearer resource_metadata="<MCP_RESOURCE_URL origin>/.well-known/oauth-protected-resource/mcp", scope="profile"` (+ `error="invalid_token"`; the body never says which check failed);
missing scope → `403 insufficient_scope`; the identity provider being unreachable → `503`/`429` JSON `{ "error": "server_error" }` **without** a challenge (the client keeps its good token); non-`POST` → `405` (stateless); a `Host` that is not
the configured one → `421` (DNS rebinding). The metadata (`GET /.well-known/oauth-protected-resource/mcp`, public) is `{ resource, authorization_servers: [<Clerk Frontend API>], scopes_supported: ["profile"], bearer_methods_supported: ["header"] }`.
CORS on both routes: any origin, **no credentials** (bearer only, never cookies), `Access-Control-Expose-Headers: WWW-Authenticate, Mcp-Session-Id`, requested headers (`Mcp-Method`, `Mcp-Name`, ...) are reflected when they are a plain header list.
These routes are outside `/v1` and outside the OpenAPI/audit drift tests on purpose (`UNVERSIONED_ROUTES`, `NOT_DASHBOARD` and `OUTSIDE_V1` in the tests state why): this section is their documentation.

**Audit and observability**: every change goes through the use cases' own audit path with `actor_type = mcp` (the audit check allows it), `actor_id` = the Clerk user id, `actor_label` = `<masked e-mail or user id> via <client id>` and the tool in the summary
(`... [MCP tool: update_product]`). Logs: one `mcp tool call` line per call with tool, company, user, client id, duration and outcome (**never arguments or buyer text**). Metrics: `ponteguai_mcp_tool_calls_total{tool,outcome}` and
`ponteguai_mcp_tool_duration_seconds{tool}` (bounded labels; unknown tool names are `unknown`).

### Threat model

| Threat | Mitigation |
|---|---|
| **Prompt injection** through buyer-controlled text (customer names, notes, addresses, order requests written by WhatsApp buyers, carrier texts) | Such outputs carry `untrusted: true` and a notice; control characters are stripped and each string is capped; tool descriptions and the server instructions tell the model to treat them as data; destructive tools say so (`destructiveHint`) so clients ask the user; **there is no tool that moves money, changes who has access or reads credentials**, so a hijacked model's blast radius is the shop's own data, audited under the user's name. |
| **Confused deputy / token for another API** | Tokens must carry `aud` = `MCP_RESOURCE_URL` (Clerk "Include Audience"; checked by the adapter) and the `profile` scope; the `Host` must match; the token is never forwarded anywhere and never returned. |
| **Tenant isolation** | Company resolved from current memberships on every call; every use case runs in `TenantTransactionRunner.run(tenantId)` (RLS forced); another tenant's ids answer `not_found`/`tenant_not_found`. Proved with two tenants in the database suite. |
| **Role escalation** | Same permission model as the dashboard, checked per tool before any use case; the new `ai_access:manage` permission is owner-only. |
| **Runaway or looping client** | Per user+company rate limits, response cap, request timeout, no hard deletes. |
| **Why no refunds / billing / team / domains / credentials** | They move money or change who can act. They stay behind the dashboard's session and its role checks; AI clients get read access to refund *status* in `get_order` only. |
| **Cookies / CSRF** | The endpoint ignores cookies and sends no credentialed CORS; the only credential is the bearer token. |
| **Secrets in output** | Presenters are allow-lists (no `tenantId`, credentials, token hashes, payment links); a database test scans every tool output of a whole run for seeded secrets. |
| **Personal data** | An AI client reads what the user's role can read, including buyers' names, phones, e-mails and addresses: the owner accepts that by enabling AI access (default off, revocable at once). Logs and audit entries never carry it. |

### How to add a tool

1. Pick the use case(s) in an application layer (never an HTTP loopback) and make sure the module exports them (`exports` of its module) and that `McpUseCases` (`mcp/application/use-cases.ts`) lists them.
2. Add the tool with `defineTool` in `mcp/infrastructure/tools/*-tools.ts`: strict `z.strictObject` input with `.describe()` on **every** field, the **permission the dashboard route needs** (copy its `@Permission`), `mode` (`read` | `write`), annotations
   (`destructiveHint` when it cannot be undone; `openWorldHint` only if it contacts outsiders), `untrusted: true` when the output contains text a buyer or third party wrote, and a description that says what is irreversible or e-mails someone.
3. Return a small, allow-listed object from a presenter in `presenters.ts` (no tenant id, no secrets, no free text you do not need); page lists with `pageOf`.
4. Make sure the use case audits the change; the actor and tool name come from the request context automatically.
5. Tests: add the tool to `SAMPLE_ARGUMENTS` in `mcp-tools.test.ts` (the permission matrix then covers all four roles), the expected names list, and a flow in `mcp.integration.test.ts` (including a cross-tenant attempt). Update the catalogue table above and the CHANGELOG.
6. Do **not** add anything that refunds, bills, edits members/domains/credentials or deletes: raise it as a product decision first.

### Testing and what is not verified

`mcp-tools.test.ts` (catalogue, permission matrix, company resolution, opt-in, suspension, untrusted labelling, rate limits, error shapes), `mcp-http.test.ts` (verifier adapter against Clerk-shaped answers, 401/403/5xx semantics, metadata,
CORS, Host check, kill switch, the official SDK client) and `mcp.integration.test.ts` (database suite: the whole application with the official SDK client over HTTP against PostgreSQL: flows, roles, isolation, audit rows, secret scan).
`scripts/mcp-e2e/` boots the API with a **test-only** entrypoint that swaps the verifier for HMAC-signed local tokens and runs a full tool session (`node --import tsx scripts/mcp-e2e/server.ts` then `session.ts`; never part of the build or the image).
**Not verifiable without a Clerk instance and a browser**: the real OAuth consent/registration flow of Claude/Cursor/VS Code and Clerk's real token format (JWT vs opaque, `aud`, scopes): the adapter is tested against Clerk-shaped answers of
`authenticateRequest` only. Do one real sign-in from each client before go-live.

## Audit log

Every state change made through the dashboard API, by a provider webhook or by the platform's staff writes an entry to `audit_logs`:
`occurred_at`, `actor_type` (`user | platform_admin | system | webhook | mcp`), `actor_id`, `actor_label` (a snapshot: name or masked e-mail), `action` (dotted, e.g.
`order.refund.requested`), `entity_type`/`entity_id`, `summary`, `changes`, `store_id`, `request_id`, `ip`, `user_agent` (truncated). `tenant_id` is NULL only for platform-level events.

- **Same transaction**: use cases call the `AuditLogger` port **inside** their `TenantTransactionRunner` scope, so the entry exists if and only if the change committed
  (a rolled-back change leaves nothing). `recordDetached` (own transaction, failures only logged) exists for events with no transaction to join; nothing uses it for a change today.
  Request context (request id, IP, user agent, actor) travels in `AsyncLocalStorage`; guards set the actor (`user`, `platform_admin`), webhook use cases set `webhook`.
- **What is recorded**: only the allowlisted, non-sensitive fields per entity (`AUDIT_FIELD_ALLOWLIST` in `audit/domain/audit.ts`): never secrets, credentials, tokens, message
  bodies or customer contact data. `changes` is **field-level**: `{ "<field>": { "before": ..., "after": ..., "truncated"?: true } }`, computed from the state read inside the same transaction
  as the change. **Updates** carry only the fields that actually changed (both sides), **creates** only `after`, **deletes** only `before`. Values are scalars (or short arrays of them):
  strings are scrubbed with the log redaction rules and cut at 200 characters (`truncated: true`); the long free-text fields (`agent.systemPrompt`, `description`) keep **no text at all** when
  they do not fit, only `{ "truncated": true }`. Changed fields that are personal or not allowlisted (store `contactEmail`/`contactPhone`, order `shippingAddress`/`notes`, shipment contact
  and notes, customer name/phone/e-mail) are listed by name only in `"redactedFields": [...]`. Any key that looks like a secret (`secret`, `token`, `password`, `key`...) is dropped whatever
  the entity; credentials events record the provider only. Example: `{ "status": { "before": "pending_payment", "after": "paid" } }`.
- **Append-only**: the runtime role has only `SELECT`/`INSERT` (`UPDATE`, `DELETE`, `TRUNCATE` revoked), RLS has select+insert policies only (tenant, or the system scope), and a trigger
  refuses `UPDATE`/`DELETE`/`TRUNCATE` for **every** role. The only exit is **retention**: `pnpm audit:purge --older-than-days=730` (`--dry-run` is the default, `--apply` deletes in batches)
  runs as the **owner role** (`DATABASE_MIGRATION_URL`) and switches on `app.audit_purge` for its own transactions. `AUDIT_RETENTION_DAYS` (default 730, 30-3650) is the default period;
  schedule the command (cron / CI). The only other exit is the platform deletion of a whole tenant, which purges that tenant's entries through a guarded function (see
  [Tenant deletion](#tenant-deletion-lgpd-erasure-of-a-company)); nothing else in the API ever deletes entries.
- **Coverage and the drift test**: `audit/domain/audit-routes.ts` maps **every** `POST/PUT/PATCH/DELETE` route under `/v1` to the action(s) it writes (or to a reviewed exemption with a
  reason: signed upload URLs, theme preview, the channel QR code, the dev upload target, and the anonymous public storefront). `audit-drift.test.ts` fails when a new route is in
  neither list, when an entry points at a route that no longer exists, and when a declared action is never written by any use case. Audited today: tenant/store/theme/product/customer
  create-update, order status changes, manual payments and share links, shipments and events (also carrier webhooks), refunds, gateway credentials saved (provider only), members
  invited/role changed/removed, invitations, domains, billing checkout/portal and Stripe subscription changes, agents, channels, conversations (status, staff replies: no bodies), order
  requests, tenant suspension and admin actions. *There is no product delete route (products are deactivated with `active: false`) and no credential removal route.*
- **Reading**: `GET /v1/audit-logs` (`audit:read`: owner, admin) with filters `actor`, `actorType`, `action` (prefix: `order.` matches `order.refund.requested`), `entityType`, `entityId`, `storeId`,
  `from`, `to`, `limit` (1-200), `offset`; newest first with `X-Total-Count`. `GET /v1/audit-logs/export` is a CSV (at most 10,000 rows, `X-Export-Truncated`), formula-injection-safe (cells
  starting with `= + - @` are prefixed with `'`), and **the export itself is audited** (`audit.exported`).

## Platform admin (back-office API)

The SaaS owner's API, for the admin screens that live in the dashboard under `/admin`. **Who is a platform admin is a Clerk role, not configuration**: a user is an admin if and only if
their Clerk **`publicMetadata.role` is exactly the string `"admin"`**. `unsafeMetadata` is **never** trusted (the user can edit it from the browser), and neither are the session token's claims
or any request header. The API is always mounted; per request: no or invalid session `401`; a signed-in user who is **not** an admin `404` (the admin API's existence is hidden); an admin
that sends **`x-tenant-id`** `400` (admins never act inside a tenant, there is **no impersonation by design**). The routes are rate limited per IP (120/min, fails closed), reading a specific
tenant is audited (`admin.tenant.viewed`, in the tenant's own trail), and every write is audited with `actor_type = platform_admin`.

- **How it checks.** After the normal Clerk JWT verification gives the user id, the API calls Clerk's Backend API, `GET https://api.clerk.com/v1/users/{userId}` with
  `Authorization: Bearer <CLERK_SECRET_KEY>` (`@clerk/backend` `users.getUser`), and tests `publicMetadata.role === "admin"` with strict string equality (`"Admin"`, `["admin"]`,
  `{ "name": "admin" }`, numbers, other roles: not admins). Answers are **cached per user for 30 s, positive and negative** (bounded to 1000 users; concurrent requests share one lookup).
- **Fail closed.** If Clerk cannot answer (HTTP error, `429`, a lookup slower than 3 s) the request is **denied with `503 service_unavailable`** (not a 404: the caller is already a verified
  user and a transient outage should not look like "you are not an admin"), nothing is cached, and a throttled warning is logged (at most one per minute).
- **Making someone an admin.** Clerk Dashboard > **Users** > the person > **Public metadata** > `{ "role": "admin" }` (**never** "Unsafe metadata"). No redeploy: it takes effect within
  30 s (cache), and removing it revokes access within 30 s. Anyone who can edit users in the Clerk Dashboard can create admins, so keep the Dashboard seats few, and use a **Clerk application
  dedicated to Ponteguai**: a Clerk instance shared with another product would share the `role` too.
- The adapter takes the Clerk Backend API address as a constructor option, so tests use a fake (`src/modules/identity/infrastructure/testing/fake-clerk.ts`); the e2e stack redirects `api.clerk.com` to it. The
  former `PLATFORM_ADMIN_USER_IDS` is removed (if still set, one warning at boot: ignored).

| Route | What |
|---|---|
| `GET /v1/admin/overview` | tenants by status and plan, MRR estimate (sum of the price each `active` paid subscription actually pays, retired/grandfathered prices included), GMV of the last 30 days (net of refunds, **live orders only**), fees invoiced in 30 days, live orders in 24 h / 7 d (+ `testLast7d`), dead and failed AI jobs, pending/failed domains, overdue fee periods |
| `GET /v1/admin/tenants?q&status&plan` | paginated (`X-Total-Count`): plan, subscription status, stores, members, last activity |
| `GET /v1/admin/search?q` | global search for support ("who owns the store `teste`?"): `q` (2-100 characters, case-insensitive, partial) against tenant names, store slugs (current and former), store names, custom domain hostnames, allowed origins (a pasted URL is reduced to its host) and members' e-mails and names; a pasted uuid also finds the tenant, store or order. `{ query, results: [{ kind: tenant\|store\|domain\|member\|order, label, detail, tenant: { id, name, status }, store, matched: { field, value, exact } }] }`, exact matches first, each entity once, at most 20 per kind, not paginated. Plain `ILIKE` scans (no index): fine at the platform's size |
| `GET /v1/admin/tenants/:id` | profile, members, stores with domains, `paymentsMode` (`test`/`live`/`none`) and `testOrders` per store, subscription, usage vs plan limits, live GMV by month (6) and total `testOrders`, last activity, AI job counts, recent audit entries |
| `POST /v1/admin/tenants/:id/suspend` / `unsuspend` | `{ "reason" }` required (3-500 characters), `409` if already in that state. The suspend reason is shown to the tenant in `403 tenant_suspended` (`error.details.reason`, scrubbed, max 300 characters): write it for the customer. `unsuspend` answers `409` once a deletion of the tenant exists |
| `POST /v1/admin/tenants/:id/delete` | `{ "confirmName" }` (the exact company name): **irreversible** deletion of a **suspended** tenant (`422` if active), `202` with the progress; the steps run in the background. See [Tenant deletion](#tenant-deletion-lgpd-erasure-of-a-company) |
| `GET /v1/admin/tenants/:id/deletion` | progress or record of a deletion (`running \| failed \| completed`, steps, counts, `lastError`, `resumable`); `404` if none was ever requested |
| `GET /v1/admin/audit-logs` | the audit log across tenants (same filters plus `tenantId`) |
| `GET /v1/admin/ai-jobs?status=dead\|failed`, `POST /v1/admin/ai-jobs/:id/retry` | inspect and re-queue (`409` if the conversation already has a queued job) |
| `GET /v1/admin/domains?status` | custom domains (default: pending and failed) |
| `GET /v1/admin/channels?status&attention&q` | every WhatsApp channel across tenants, the ones needing attention first (`X-Total-Count`): tenant, store, integration, stored status, agent (name, active), last inbound / outbound (agent or staff) message, conversations waiting for a person (`human`), and `attentionReasons` (`disconnected`, `no_agent`, `agent_inactive`, `agent_not_answering` = a contact message of the last 24 h in an agent-handled conversation unanswered for 15+ minutes). `attention=true` keeps only those. Agents, conversations and messages are read in each tenant's own scope (one short transaction per tenant with channels); instance credentials and contact numbers are never returned |
| `GET /v1/admin/ai-usage?month=YYYY-MM` | AI usage per tenant for a Brazilian calendar month (default: current; never future), heaviest first (`X-Total-Count` = tenants): agent replies (the counter the plan allowance uses) vs the **current** plan's limit with `percentUsed`, AI jobs that ended dead/failed in the month, and `estimatedCostCents` (an **estimate**: R$ 0,02 per reply, constant in `src/modules/admin/domain/insights.ts`); `totals` cover every tenant. Reads each tenant in its own scope |
| `GET /v1/admin/billing/fee-periods?status` | `invoiced \| paid \| waived \| overdue` (overdue = invoiced and unpaid 14+ days after the period ended) |
| `GET /v1/admin/refunds?status` | refunds across tenants (default `pending`, oldest first, `X-Total-Count`; `resolvable` = pending for 15+ minutes) |
| `POST /v1/admin/refunds/:id/resolve` | `{ "outcome": "succeeded" \| "failed", "note" }`: closes a refund stuck in `pending` (see [Refunds](#refunds-pagarme-with-the-tenants-own-key)); audited `admin.refund.resolved` |
| `GET /v1/admin/billing/plans`, `GET .../plans/:id` | every plan (archived included) with `prices` (current first, then retired) and `subscribers` per plan and per price (entitled subscriptions; `null` for the default plan); `X-Total-Count` |
| `POST /v1/admin/billing/plans` | `{ key, name, description?, feeBps, limits: { stores, members, channels, agents, aiRepliesPerMonth }, trialDays?, sortOrder?, monthlyPriceCents \| stripePriceId }` (all five limits required, `null` = unlimited; exactly one of the last two; optional `Idempotency-Key`): `201` with the plan. `monthlyPriceCents` creates the Stripe Product and monthly BRL Price; `stripePriceId` adopts and validates an existing one. `409` duplicate key or price, `422 billing_not_configured` without Stripe. Audited `admin.billing.plan.created` |
| `PATCH /v1/admin/billing/plans/:id` | `{ name?, description?, feeBps?, limits?, trialDays?, sortOrder? }` (`limits`, when sent, replaces all five: send every key; the `key` is immutable; the default plan has no trial). Audited `admin.billing.plan.updated` |
| `POST /v1/admin/billing/plans/:id/price` | `{ monthlyPriceCents }`: new Stripe price, the old one retired but kept by its subscribers; answers `{ plan, subscribersOnRetiredPrices, portalSync: "done" \| "manual" }`. Audited `admin.billing.plan.price_changed` |
| `POST /v1/admin/billing/plans/:id/archive` / `unarchive` | archived plans cannot be chosen by new subscribers but keep serving theirs; the default plan cannot be archived (`422`). Audited `admin.billing.plan.archived` / `unarchived`. There is no delete |
| `GET /v1/admin/tenants/:id/plan-grant` | `{ active, history }`: the active plan grant (or `null`) and the last 50 grants, newest first, each with `status` (`scheduled \| active \| expired \| revoked`), `reason`, `grantedBy` (Clerk id), `startsAt`, `expiresAt`, `revokedAt`/`revokedBy` |
| `POST /v1/admin/tenants/:id/plan-grant` | `{ planKey, reason, expiresAt? }`: gives the tenant an **active, non-default** plan without Stripe, until `expiresAt` (ISO date-time with a time zone, future, within 5 years; omit/`null` = until revoked). Replaces the current grant. `201` with the grant; `400` unknown/default/archived plan or bad date; `404` unknown tenant. Audited `admin.billing.plan_granted` in the tenant's trail. See *Plan grants* in [Billing](#billing-stripe-plans-in-the-database-subscription--revenue-fee) |
| `POST /v1/admin/tenants/:id/plan-grant/revoke` | ends the active grant now (`409` when there is none). Audited `admin.billing.plan_grant_revoked` |

The tenant list and detail show the **effective** plan (`planKey`/`planName` in rows, `plan` in the detail) with its `planSource` / `plan.source` (`grant | subscription | default`);
rows carry `grantExpiresAt` and the detail the active `planGrant`. The `plan` filter of the list and the overview's `byPlan` count the effective plan too.
| `GET /v1/admin/announcements?status`, `GET .../announcements/:id` | service notices to the companies (`draft \| sending \| sent \| failed`) with `counts: { recipients, sent, failed, pending }`; the detail adds `audienceSize: { companies, emails }` for a draft and up to 100 `failures` (company, e-mail, attempts, provider error) |
| `POST /v1/admin/announcements`, `PATCH .../:id` | `{ subject, body, audience: "all_active" \| "plan" \| "tenants", planKeys?, tenantIds?, recipientRoles?: "owners" \| "owners_admins", includeSuspended? }` (optional `Idempotency-Key` on create); only drafts change (`409` after sending). Audited `admin.announcement.created` / `updated` (the body is never audited) |
| `POST /v1/admin/announcements/:id/preview` | `{ subject, html, text }` exactly as sent; sends nothing |
| `POST /v1/admin/announcements/:id/test` | sends it (subject `[TESTE] `) only to the calling admin's own e-mail; no delivery is recorded. Audited `admin.announcement.test_sent` |
| `POST /v1/admin/announcements/:id/send` | `{ expectedRecipients }` (the e-mails the admin confirmed; `409` when the audience changed since): records one pending delivery per address and answers at once with status `sending`; a second call changes nothing (`Idempotent-Replayed: true`). Audited `admin.announcement.send_started` |
| `GET /v1/admin/health` | platform health (see below): `status` `ok \| degraded \| down` with `reasons`, API version and uptime, migrations applied vs shipped, every integration (configured, details, state, last success / last error), MCP server reachability, AI jobs dead/failed in 24 h with the latest error, failed domains, overdue fee periods |
| `POST /v1/admin/health/check/:integration` | live check of `llm` (one tiny **paid** model call) or `evolution` (the doctor's harmless request): `{ integration, ok, detail, latencyMs, checkedAt }`, updates its last success / last error; once a minute per integration and process (`429` + `Retry-After`), `404` for other integrations, `422` when not configured |

Plan writes call Stripe first (idempotent), then write the plan, its prices and the audit entry in **one transaction**; if the insert fails after Stripe succeeded, the Stripe ids are logged loudly
(the orphaned product/price is harmless and can be adopted with `stripePriceId`). See [Billing](#billing-stripe-plans-in-the-database-subscription--revenue-fee) for what each edit means for subscribers.

**Announcements** (tables `announcements` and `announcement_deliveries`, platform-level: only the system scope reads or writes them, nothing is ever deleted). The audience
is resolved once, when sending: owners (or owners and admins) with an e-mail of every active company, of the companies whose effective plan is in `planKeys`, or of the
companies in `tenantIds`; suspended companies are excluded unless `includeSuspended` (never for "all active"); an address shared by several companies gets **one** e-mail
(`unique (announcement_id, email)`). A background dispatcher in every API process (started at boot, so a send interrupted by a restart resumes; replicas share the work
with `FOR UPDATE SKIP LOCKED` and a 5-minute claim) sends 10 e-mails, pauses 2 s, and so on; a failed address is retried after 10 minutes, up to 3 attempts, then listed
as failed. The announcement ends `sent` (some deliveries may have failed) or `failed` (none went out). Delivery is at-least-once only across a crash between the
provider accepting a message and the row being updated. The body is plain text with a few markdown-lite rules (paragraphs, `- ` bullets, `# ` headings, `**bold**`,
bare http(s) links), escaped first; every e-mail ends with "Você recebe este aviso por ser responsável por uma loja na Ponteguai." (service notices: no unsubscribe link).

Gaps, on purpose: **Stripe webhook failures are not listed**, because the platform only records the events it processed (`webhook_events`), not the ones that failed. Fee periods have no
`failed` status either, hence `overdue`.

**Platform health** (`GET /v1/admin/health`): a misconfigured provider (e.g. the AI Gateway refusing every call) shows up here instead of only in the logs.
- **Last success / last error** of the language model (`llm`), WhatsApp (`evolution`), e-mail (`email`, the message names the provider) and Stripe
  (`stripe`) are recorded **in memory by each API process** where the calls happen (the adapters are wrapped by `trackIntegration`, the e-mail providers by `recordEmailOutcomes`): they
  reset on restart and, with several replicas, each answers with what it saw. Our own refusals (validation, not found, plan limits) are not provider failures. Messages are scrubbed
  (secrets, e-mail addresses, phone numbers) and cut at ~300 characters. State: `failing` when the last call failed (no success since), `ok`, `unknown` (configured, not called yet),
  `disabled` (not configured), `down` (checked now and unreachable).
- Database and Redis come from the readiness probes on every call, migrations are compared with the files of this build, and the public MCP server is asked at
  `MCP_HEALTH_URL` (default `http://mcp:3100/health`, the compose service; `off` to skip) at most every 30 s; its `version` is shown when its `/health` reports one.
- `status`: `down` when the database is unreachable or migrations are pending; `degraded` when Redis or the MCP server is unreachable, an integration is `failing`, the health
  queries failed, AI jobs died in the last 24 h or the AI queue is backed up (`ai_queue_backlog`: a queued job was due more than `ALERT_QUEUE_BACKLOG_SECONDS`, default 300, ago and
  nobody picked it up: the worker is stopped or cannot keep up); otherwise `ok`. Configuration is reported as hosts, model ids, provider names and switches, **never secrets**. No paid call
  is made by this route: the live checks are explicit (`POST .../check/:integration`). Pagar.me is per store (tenant credentials) and is not listed.

**Alerts.** Nobody should have to open that page to learn something is wrong:
- **Platform alerts (e-mail)**: with `PLATFORM_ALERT_EMAILS` set (comma separated), a **health monitor** in the API process reads the same report every `HEALTH_MONITOR_INTERVAL_SECONDS`
  (default 300; the first check 30 s after start) and writes to those addresses when a reason **lasts for two checks in a row** (blips are ignored), repeats it every `ALERT_REMINDER_HOURS`
  (default 6) while it lasts, and writes once more when it is **recovered**. One message groups what is new. State is per process (one API replica is enough; with several each would
  write). Without `PLATFORM_ALERT_EMAILS` the monitor does not run. It cannot tell you the API itself is down: pair it with an external uptime check (see the infra repository's `docs/monitoring.md`).
- **WhatsApp channel dropped (e-mail to the store's owners and admins)**: when Evolution reports `close` for a channel that was `connected`, the staff is told which channel lost its
  connection, what stops working (the agent, and the WhatsApp notices to buyers) and that they must read the QR code again under *Canais*. The pairing steps of a new channel and repeated
  `close` events are silent.
- A **dead AI job** already alerts the store's staff (and tells the customer a person will answer); `ai_jobs_dead` and `ai_queue_backlog` are the platform-side view of the same problem.

**Suspension** (`tenants.status`): the dashboard API answers `403 tenant_suspended` (except `GET /billing`), the storefront, the order pages and the custom domains of its stores
answer 404 (resolution joins the tenant), checkout is blocked, the AI worker does not claim its jobs (they wait and run again when reinstated), buyer e-mails are skipped and nothing about
Stripe billing changes. It is reversible and the reason is kept in the audit log. Database side: the runtime role may update only the four suspension columns, a trigger refuses to change them
outside the system scope, and the admin queries read through narrow system-scope `SELECT` policies (`tenants`, `billing_fee_periods`, `refunds` were added; the rest existed): without the
system flag a session still sees nothing outside its own tenant (proved in the database suite).

### Tenant deletion (LGPD erasure of a company)

There is no self-service deletion: a company that asks to be deleted (including an LGPD erasure request for the whole company) writes to the platform, and a platform
admin **suspends** it, then calls `POST /v1/admin/tenants/:id/delete` with `{ "confirmName": "<exact company name>" }` (the dashboard's *Zona de perigo* on the company page).
It is **irreversible**: once a deletion exists the suspension can no longer be lifted. The request answers `202` at once and the steps run in the background, in this order,
each recorded in `tenant_deletions.completed_steps` as soon as it is done:

1. `billing`: the Stripe subscription is cancelled **now**, without proration credit and without an extra invoice; then the revenue fee earned since the last renewal is billed
   through the **existing final settlement** (`final:<subscription>` ledger key, the same path a cancellation webhook takes: nothing is forfeited, except when the subscription
   currency is not BRL, which is logged). Stripe keeps the customer and its invoices (fiscal records; the final invoice is still collected). Skipped without Stripe.
2. `secrets`: payment gateway and carrier credentials (`payment_credentials`) and the sealed WhatsApp instance tokens are deleted first, so no secret survives a later failure.
3. `whatsapp`: the Evolution instance of every channel is deleted (404 counts as deleted).
4. `domains`: every custom domain is removed from the Vercel project.
5. `storage`: every object under the tenant's prefix (`<tenantId>/...`: product images, logos, banners) is deleted.
6. `data`: **one transaction** in the tenant's own scope (RLS applies): every row of every tenant table, children first (`TENANT_TABLES_IN_DELETE_ORDER` in
   `drizzle-tenant-deletion.repository.ts`: orders, items, shipments and events, payments, refunds, customers, catalog, stores and slugs, conversations, messages, AI jobs, agents,
   channels, members, invitations, subscription, fee ledger, notification ledger, webhook events...), then the tenant's **audit entries** and the `tenants` row.

A step that fails stops the run (`status: failed`, `lastError` = step + a safe message; unexpected errors are only logged); calling `POST .../delete` again (same `confirmName`)
**resumes** from that step. Every step is idempotent. A run interrupted by a restart stays `running` and becomes resumable after 15 minutes without progress. Until `data`
commits, the tenant still exists (suspended).

**Kept on purpose**, platform-level and without personal data: the `tenant_deletions` row (tenant id and name, the admin's Clerk user id, when it was requested and finished,
counts) and two audit entries with `tenant_id` NULL (`admin.tenant.deletion_requested`, `admin.tenant.deleted`). **Clerk users and their `users` rows are not deleted**:
a person may belong to other companies (or create one); only their memberships go. Released slugs and hostnames become available to others.

Database side (`0005_tenant_deletion.sql`): the audit log stays append-only for the runtime role; the tenant's entries are removed only by `purge_tenant_audit_logs(tenant)`, a
`SECURITY DEFINER` function that switches on `app.audit_purge` for its own statement and refuses unless it is called from that tenant's scope while its deletion is `running` and
the tenant is suspended. A trigger refuses to delete a `tenants` row in any other situation. `tenant_deletions` has forced RLS (system scope writes, a tenant reads only its own
row) and the runtime role cannot delete from it. A unit test fails when a table of `schema.ts` has a `tenant_id` and is not in the delete order.

Not built (follow-up): a JSON **export** of a tenant's data before deletion (`GET /v1/admin/tenants/:id/export`); export what the company needs from the dashboard
(order and audit CSVs) before deleting. A buyer's own request is served by the company itself, see [Customer data (LGPD)](#customer-data-lgpd-export-and-erasure).

### Customer data (LGPD): export and erasure

A buyer (a company's customer) can ask the company for a copy of their data or to be forgotten (LGPD art. 18). The company serves it from the dashboard (customer page) with two
routes, both needing `privacy:manage` (owner, admin) and both audited **without the data** (`customer.exported`, `customer.erased`, counts only):

- `GET /v1/customers/:id/export`: one JSON file (`Content-Disposition: attachment`, `Cache-Control: no-store`) with the customer, every **order** (items, delivery address, notes,
  shipments with contact and buyer-visible timeline, payments, refunds), the custom **order requests** and the **WhatsApp conversations** with the customer's number with every message.
  Conversations and requests are matched by the **last 10 digits** of the phone (the rule `findByContact` already uses), so `+55 (45) 99999-0001` finds `5545999990001`; a customer
  without a phone matches none.
- `POST /v1/customers/:id/erase` with `{ "confirmName": "<exact customer name>" }`: irreversible, one transaction in the tenant's scope. **Orders and payments stay**, because the
  company must keep fiscal records, but are anonymized: the customer row becomes `Cliente removido` (no phone, no e-mail, `erasedAt` set, read-only, never matched by contact again);
  every order of the customer loses its delivery address, notes and **tracking token** (`public_token_hash`, and the sealed copy in `checkout_requests` is deleted, so the order page can
  no longer be opened); its shipments lose contact name, phone and notes, their manual timeline notes become `Removido (LGPD)` and raw carrier payloads are dropped; the **conversations**
  with the number are deleted with all their messages and queued AI jobs; the custom requests keep their items but lose name, phone (`removido`) and notes. Refused with `422` while the
  customer has an order in progress (`pending_payment`, `paid`, `in_fulfillment`: they still need the contact) or when the data was already erased; `400` when `confirmName` does not
  match. Migration `0010_customer_erasure.sql` adds `customers.erased_at`.
- **Not touched**: data held by third parties (the payment gateway's records, WhatsApp/Meta, e-mail providers), the audit log (it holds no buyer data: names, phones and e-mails are never
  stored there) and the company's own backups. Say so to the buyer.

## Observability

- **Logs**: structured JSON (`pino`) on stdout, one object per line with `level`, ISO `time`, `service`, `version`
  (the `version` of `package.json`) and, inside a request, `requestId`, `tenantId` and `userId`. Nest's own `Logger` is bridged, so every
  module logs the same way; development pretty-prints when `pino-pretty` is installed. `LOG_LEVEL` controls verbosity. **Central
  redaction** runs before anything is written: sensitive keys (authorization, cookies, tokens, secrets, passwords, signatures,
  API keys...) are masked at any depth, and free text is scrubbed of bearer tokens, JWTs, provider keys, credentials inside URLs,
  secret-looking query parameters, base64 images and long opaque tokens (order tokens, preview tokens). UUIDs are kept.
- **Request ids**: `X-Request-Id` is accepted when it is 8-100 characters of `[A-Za-z0-9._:-]`, otherwise generated; it is always
  returned, appears in every log line of the request, in error responses (`error.requestId`) and as a Sentry tag.
- **Access log**: one `request completed` line per request: method, route **template** (`/v1/orders/:id`, never the raw URL),
  status, duration, tenant, user, request id. Never bodies, headers, cookies or query strings. Unmatched paths share the labels
    `(unmatched)` and `/v1*path` (404s under the version prefix); health checks and scrapes log at debug level.
- **Sentry** (optional, `SENTRY_DSN`, `SENTRY_ENVIRONMENT`, `SENTRY_SAMPLE_RATE`, `SENTRY_TRACES_SAMPLE_RATE`, release from
  `package.json` version): only unexpected exceptions (HTTP 500), the key service being down and unhandled rejections /
  uncaught exceptions are reported; validation and other domain errors (4xx), expected provider failures and HTTP exceptions are not.
  `beforeSend` drops bodies, cookies, query strings and personal data (keeps the user id) and scrubs every string; `sendDefaultPii`
  is off.
- **Metrics** (`prom-client`): collected in memory (and asserted by the tests) but **not exposed**: there is no `/metrics` endpoint and no token
  variable (`METRICS_TOKEN` is ignored with a warning). Series: `ponteguai_http_request_duration_seconds{method,route,status_class}`, Node process metrics,
  `ponteguai_db_pool_connections{state}`, `ponteguai_ai_jobs{status}` and `ponteguai_ai_jobs_oldest_age_seconds{status}`,
  `ponteguai_ai_job_attempts_total{outcome}`, `ponteguai_mcp_tool_calls_total{tool,outcome}` and `ponteguai_mcp_tool_duration_seconds{tool}` (MCP tool calls), `ponteguai_provider_calls_total{provider,outcome}` and
  `ponteguai_provider_call_duration_seconds{provider}` for `llm`, `stripe`, `pagarme`, `evolution`, `vercel` and `email_<provider>`.
  Labels are bounded (no tenant, user or order ids).
- **Health**: `GET /health/live` (and the alias `GET /health`) says the process is up and touches nothing else. `GET /health/ready`
  checks the database (`select 1`, bounded by `HEALTH_CHECK_TIMEOUT_MS`), Redis when configured, and that every migration shipped with
  this build is applied; answers 200/503 with per-check `status`, `latencyMs` and a short `detail` (error code or class: never
  connection strings). It turns 503 as soon as shutdown begins. Use *ready* for load-balancer routing and *live* for restarts. The platform
  admin sees a fuller picture (integrations, last errors, versions) at `GET /v1/admin/health` ([Platform admin](#platform-admin-back-office-api)).
- **Shutdown and crashes**: on SIGTERM/SIGINT the API reports not ready, stops accepting connections and drains in-flight requests,
  stops the AI worker (waiting for running jobs), closes the pool and Redis, flushes Sentry and exits 0; `SHUTDOWN_TIMEOUT_MS` (15 s)
  is the hard limit (exit 1). `unhandledRejection`/`uncaughtException` are logged, reported, flushed and followed by exit 1.

## Doctor

`pnpm run doctor` (inside the container: `node dist/cli/doctor.js`) prints `PASS`/`WARN`/`FAIL`/`SKIP` per check and exits 1 on
any `FAIL`; `--json` gives machine-readable output; `--llm` additionally makes one tiny **paid** model call (off by default).
It is read-only, never prints secrets (the values of secret-looking variables and connection-string passwords are masked
literally in every message) and runs with the API's environment and runtime database role. Checks: environment validation (and
which optional integrations are on); database connectivity; the role is not superuser and does not have `BYPASSRLS`; migrations
applied; RLS enabled **and** forced on every tenant table; KEK encrypt/decrypt round trip (and that the wrap is bound to the
tenant); Redis `PING`; billing plans (exactly one default plan, a warning while it is still fee 0 and unlimited); Stripe (secret key valid, `whsec_` format, every **current plan price** in the
database exists in Stripe, is active, monthly recurring, BRL and has the amount stored in the database; retired prices and archived plans that still have subscribers are listed as information);
Clerk (secret key via a harmless read of the Backend API, which is the call the platform admin check uses, `CLERK_JWT_KEY` parses as an RSA public key, authorized parties,
webhook secret) and an informational `platform admin (clerk role)` entry with the Clerk Dashboard steps (users are never scanned); Vercel (token valid, project reachable, how many domains are configured, a warning on the Hobby plan; `SKIP` when not configured); Evolution (instances endpoint); every configured SMTP provider
(`verify()`); `PUBLIC_API_URL`/`APP_URL` (https in production, no trailing slash), `PLATFORM_DOMAIN` (bare
host names) and that they resolve in DNS; Supabase Storage (service key accepted, the bucket exists, is public, and has `allowed_mime_types` and
`file_size_limit` consistent with the upload policy; `SKIP` when no storage is configured); the authenticated MCP server (`SKIP` while `MCP_ENABLED` is off; otherwise the resource URL, its DNS, Clerk's OAuth metadata and dynamic client
registration, with the exact Clerk Dashboard steps printed as hints, no secrets); the LLM (only with `--llm`). Checks take injectable dependencies and are unit-tested with fakes, including failure paths and redaction.

## Supabase

- Create the runtime role first: `create role platform_app login password '...' nosuperuser nobypassrls;`.
  The built-in `postgres` role bypasses RLS and must not be used by the API.
- The migrations revoke `anon`/`authenticated` access to `public` tables, since this API is the only entry point.
- Runtime: transaction pooler (port 6543). Migrations: direct connection.
- Storage (images): see [Supabase Storage setup](#supabase-storage-setup).

### Supabase Storage setup

1. **Project settings**: `SUPABASE_URL` (`https://<ref>.supabase.co`) and the **service role key** (Project Settings > API; server side only, it bypasses RLS: keep it
   in the secret manager, never in a browser or a `NEXT_PUBLIC_*` variable). Set `STORAGE_BUCKET` (default `ponteguai-public`) and `UPLOAD_MAX_BYTES`.
2. **Create the bucket**, either with the CLI or by hand:
   - `pnpm storage:setup --dry-run` shows what it would do; `pnpm storage:setup` (`pnpm storage:setup:prod` / `node dist/cli/storage-setup.js` in the image) creates or
     updates the bucket through the Storage API (`POST/PUT /storage/v1/bucket`). It is idempotent: the bucket ends up **public**, `file_size_limit = UPLOAD_MAX_BYTES`,
     `allowed_mime_types = image/jpeg, image/png, image/webp, image/avif`.
   - By hand: Dashboard > Storage > New bucket > name = `STORAGE_BUCKET`, **Public bucket** on, *Restrict file size* = `UPLOAD_MAX_BYTES`, *Allowed MIME types* = the four types above.
   - Why the bucket matters: a signed upload URL fixes the object **path** but not the type or the size, so the bucket limits are what the storage enforces.
3. **Verify**: `pnpm run doctor` (the `supabase storage` check: key accepted, bucket exists, public, limits and types match).
4. **How the upload works** (so you can debug it): the API calls `POST {SUPABASE_URL}/storage/v1/object/upload/sign/<bucket>/<key>` with the service key and gets
   `{ "url": "/object/upload/sign/<bucket>/<key>?token=<jwt>" }` (valid 2 hours). It returns `uploadUrl = {SUPABASE_URL}/storage/v1` + that url and the headers the browser
   must send: `Content-Type: <mime>` and `Cache-Control: max-age=31536000` (keys are random and objects never change). The browser does `PUT uploadUrl` with the **raw
   file as the body**. The service key never leaves the API, and `x-upsert` is not sent, so an upload cannot overwrite an existing object.
5. **CORS**: Supabase Storage answers any origin by default, so uploads from the dashboard work without configuration.
6. **Reads and image transforms**: public URLs are `{SUPABASE_URL}/storage/v1/object/public/<bucket>/<key>`. Storefronts that use
   `next/image` must allow that host (`images.remotePatterns` / `IMAGE_OPTIMIZE_HOSTS`); Supabase image transformations (`/render/image/...`) are a paid feature and are
   not used by this API: either let Next optimize the images or serve them as they are.
7. **Cleanup of orphans** (uploads that were never saved, or replaced): `pnpm storage:sweep` is a **dry run** by default: it lists the bucket (`POST /object/list/<bucket>`, folders
   walked and paged), compares every key with what products (`imageUrls`) and stores (`logoUrl`) reference (read in the system scope), and reports the objects that are unreferenced,
   older than `--older-than=<hours>` (default 24) and shaped exactly like this API's keys (anything else in the bucket is never touched). `--apply` deletes them in batches
   (`DELETE /object/<bucket>` with `{prefixes}`, `--batch-size`, default 100). It refuses to delete when it found no reference at all (probably the wrong database) unless
   `--allow-empty-references` is given. Run it from a weekly cron/CI job with `--apply` once the dry-run reports look right.

## Known limitations

- **Refunds** were verified against the documentation of Pagar.me and a fake HTTP server that follows it (card sync answer, Pix/boleto `pending_refund`, errors), **not** against a real
  Pagar.me sandbox: run a sandbox card refund, a Pix refund and the `charge.refunded` webhook before go-live. Boleto refunds are manual by design (see Refunds).
- **Audit log and admin API**: Stripe webhook failures are not tracked (no failure table); retention is an operator-run job (`pnpm audit:purge`), not automatic; the admin API shows
  aggregates and lists, it deliberately cannot read a tenant's customers or orders.
- **Authenticated MCP**: the real Clerk OAuth consent flow (Claude/Cursor/VS Code signing in) and Clerk's real token format were **not** exercised: the Clerk adapter is tested against
  `authenticateRequest`-shaped answers and the rest with locally minted tokens. Do one real sign-in per client before go-live. Tools have no `outputSchema` (results are text + `structuredContent`),
  and the MCP server is stateless (no server-initiated messages or resumable streams).

- Image uploads and the Supabase Storage adapter were verified against a fake of the REST API (request shapes follow the Supabase Storage documentation), not
  against a real project: run `pnpm run doctor` and one upload from the dashboard against your bucket before go-live. There is no per-plan storage quota;
  images uploaded but never saved are removed by `pnpm storage:sweep` (run it from a cron, see "Supabase Storage setup").
- Buyer shipment e-mails are at most once (no retry) and have no "out for delivery" step; the order page link is not included (the token is not recoverable).
- A buyer's LGPD export and erasure are self-service for the company ([Customer data (LGPD)](#customer-data-lgpd-export-and-erasure)); data the platform's subprocessors hold (gateway, WhatsApp, e-mail providers) and the company's backups are outside it. A whole company is deleted by the platform admin (see [Tenant deletion](#tenant-deletion-lgpd-erasure-of-a-company)).
- Delivery of AI turns is at-least-once (see the queue notes above): a crash between sending a WhatsApp reply and recording it
  can repeat that reply. Dead jobs need a person (the staff alert says so); there is no dashboard view of the queue yet.
- Redis (rate limiting) was verified against a fake (the Lua script runs on an in-process Redis implementation), not against a live service: run `pnpm run doctor` against a real one before go-live.
- E-mail links assume dashboard routes `/invite`, `/orders`, `/order-requests` and `/conversations` under `APP_URL`; adjust
  them in `email-notifiers.ts` / the notifiers when the dashboard is built. Pagar.me, Evolution and the SMTP
  providers' own APIs were not exercised against live accounts (SMTP delivery is tested against a local SMTP server).
- Audio and images without caption are not interpreted (the agent asks for text).
- **Vercel custom domains** were verified against a fake Vercel server that follows the REST documentation (add / get / verify / remove project domain, domain
  configuration), **not** against a real Vercel account: before go-live add a real subdomain and an apex, check the `dnsInstructions`, set the DNS and watch it become `active`
  (and try a hostname that lives in another Vercel account to see the TXT challenge). Vercel's exact error codes for a hostname held by another project are handled generically.
- Pagar.me and Evolution adapters were verified against local fakes that follow their documentation, not
  against live accounts: run a sandbox payment and a test number before going live. The same goes for Stripe (tested
  against a local fake of its API and the real SDK): run a test-mode subscription through a renewal (Stripe test clocks)
  and confirm the fee line appears on the invoice before charging real customers.
- A paid order that was cancelled in the meantime stays cancelled; its payment shows as paid so staff can refund it.
- Frontends (dashboard, storefront) are separate projects and are not part of this repository.
