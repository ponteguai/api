# ponteguai-api/e2e

End-to-end tests (Playwright + TypeScript) for **Ponteguai**, split by project and sharing one backend harness that lives here:

| Where | What it tests | Runs against |
| --- | --- | --- |
| `ponteguai-api/e2e` (this folder) | **API contract, no browser** (image uploads, `X-Total-Count`, `/v1/openapi.json`, buyer e-mails through a fake SMTP server, refunds, carriers and shipment events, audit log, platform admin and tenant suspension, platform domain and custom domains through a fake Vercel, public rate limits and the trusted-frontend headers, store test mode) | the stack below |
| `ponteguai-storefront/e2e` | **Storefront in a browser** (catalog with total, numbered pager and SEO metadata, cart, checkout, order tracking, themes and `?preview=`, tenancy by path / host / verified custom domains, suspended stores, mobile, accessibility, uploaded images, store test mode) | the stack below + `next dev` started by its own Playwright config |
| `ponteguai-dashboard/e2e` | **Dashboard in a browser** (sign in, store, product, photo upload, pagination, order and shipment, refund dialog, Atividade, admin back-office, custom domain, design editor, team invitation, test mode) | the stack below, with real Clerk keys, + `next dev` started by its own Playwright config |

Each project owns the tests of what it ships, so a change in one repository changes its own e2e in the same pull request. What is shared
(this folder's `lib/` and `stack/`) is browser-free: **Postgres with row-level security** (as the runtime role `platform_app`), the **real
API**, and fakes for the third parties only: Pagar.me (payment links), the OpenAI-compatible model behind "design with AI", Vercel
(project domains), an SMTP sink and the Clerk Backend API. Clerk sessions are locally signed tokens for the storefront and API suites and
**real** for the dashboard suite.

A frontend's e2e never runs the *other* frontend: the dashboard's specs check what the storefront would show through the public API
(`/v1/public/...`) instead of opening the storefront.

## Layout

```
ponteguai-api/e2e/
  lib/        shared by the stack scripts and every project's specs: config, state file, API client, Clerk-style JWT + webhook signing,
              fixtures that create users / tenants / stores / products / orders through the API, theme builder. `lib/index.ts` is the
              entry point the other repositories import (browser-free: it must never import `@playwright/test`)
  stack/      `pnpm e2e:up` / `e2e:down`: Postgres, migrations, API, fakes, edge proxy, demo seed (no frontend)
  tests/
    fixtures/  `test` with per-test data (`provision`), no browser page
    api/       *.api.spec.ts
  playwright.config.ts   the `api` project (no browser), HTML + JUnit reporters
ponteguai-storefront/e2e/   specs/, fixtures/, global.setup.ts (warm-up of `next dev`), playwright.config.ts (starts the storefront), harness.ts
ponteguai-dashboard/e2e/    specs/, fixtures/, pages/, global.setup.ts (Clerk testing token), playwright.config.ts (starts the dashboard), harness.ts
```

The repositories must sit side by side: the frontends import the harness from `../../ponteguai-api/e2e/lib/index.js` (through their
`e2e/harness.ts`) and start it with `pnpm --dir ../ponteguai-api e2e:up`. Nothing of the frontends is modified by the stack, and nothing here
imports the frontends. Each `e2e/` folder has its own `package.json` (`"type": "module"`), `tsconfig.json` and `eslint.config.mjs`, and is
excluded from the repository's own build, typecheck, lint and Docker context.

## Quick start (Windows, PowerShell, Node 22, pnpm 12)

```powershell
# once: Postgres without Docker, installed outside the repos (default %TEMP%\pg-e2e, or set PG_EMBEDDED_DIR)
New-Item -ItemType Directory -Force $env:TEMP\pg-e2e; cd $env:TEMP\pg-e2e
Set-Content package.json '{"type":"module"}'; Set-Content .npmrc 'registry=https://registry.npmjs.org'
npm install embedded-postgres pg; cd -

# in each repository, once
pnpm install
pnpm exec playwright install chromium

cd ponteguai-api
pnpm e2e:up            # ~1.5-3 minutes: database, migrations, APIs, fakes, seed. Writes e2e/.stack/state.json
pnpm e2e               # API specs (about 1.5 minutes)

cd ..\ponteguai-storefront
pnpm e2e               # starts `next dev`, warms it up, runs the storefront specs (about 3 minutes); needs the stack above

cd ..\ponteguai-api
pnpm e2e:down          # stops every process it started and deletes the database files
```

From a frontend you can also run `pnpm e2e:backend:up` / `pnpm e2e:backend:down` (they call the scripts above in `..\ponteguai-api`).
The dashboard's e2e needs a Clerk development instance and a stack started with its keys: `E2E_WITH_CLERK=1 pnpm e2e:backend:up`
(see [Dashboard specs](#dashboard-specs)).

With an existing Postgres (CI service container, local Docker) set `E2E_DATABASE_ADMIN_URL=postgres://platform_owner:platform_owner@localhost:5432/platform`
(a superuser owner and an empty `platform` database): the stack creates the `platform_app` role from the API's `docker/initdb/01-roles.sql`,
runs the API's `pnpm db:migrate` as the owner, and the API connects as `platform_app`.

Scripts, in each repository: `e2e` (run), `e2e:typecheck`, `e2e:lint`; in the API also `e2e:up`, `e2e:down`; in the frontends `e2e:backend:up`,
`e2e:backend:down`. Reports: `e2e/playwright-report/` (HTML), `e2e/test-results/junit.xml`; process logs of the stack: `ponteguai-api/e2e/.stack/logs/*.log`.

## What `e2e:up` starts

| Port | Process | Notes |
| --- | --- | --- |
| 54330 | Postgres (embedded) | or your own via `E2E_DATABASE_ADMIN_URL` |
| 3301 | `ponteguai-api` (`tsx src/main.ts`) | `TRUST_PROXY_HOPS=1`; no Vercel settings (the `development` domain provider); `FRONTEND_TRUST_TOKEN`; calls to `api.clerk.com` go to the fake Clerk (3312); users arrive through a signed Clerk webhook, sessions are RS256 JWTs minted with a key pair generated per run (`CLERK_JWT_KEY`, header `cat: cl_B7d4PD111AAA`) |
| 3302 | `ponteguai-storefront` (`next dev`) | **started by the storefront's Playwright config, not by the stack.** Path mode: `http://localhost:3302/<slug>`; no `PLATFORM_DOMAIN`; same `FRONTEND_TRUST_TOKEN` as the APIs (read from the state file; its server-side calls send `X-Frontend-Token`; dev has no trustworthy client address, so no `X-Client-Ip`). `<slug>.localhost:3302` is an unknown host (404). A custom domain is served when the request carries it as `Host` |
| 3303 | `ponteguai-dashboard` (`next dev`) | **started by the dashboard's Playwright config**, only when the Clerk variables are set |
| 3304 | fake OpenAI-compatible model | answers 1-3 valid designs; `GET /__requests` shows what the API sent |
| 3305 | fake Pagar.me | payment links + a hosted payment page; `GET /__requests` |
| 3306 | e2e edge proxy | in front of the API for the storefront (server and browser), see below |
| 3307 | second API instance with the real Clerk keys | only with `E2E_WITH_CLERK=1`; the dashboard talks to this one; its calls to `api.clerk.com` are not redirected, so its platform-admin lookup asks the real Clerk |
| 3308 / 3309 | fake SMTP server / its HTTP inbox | the API sends all e-mail here (`EMAIL_PROVIDERS=smtp`, with authentication); `GET /__messages?to=<address>` returns decoded messages |
| 3310 | fake Vercel (project domains API) | `POST/GET/DELETE /v9|v10/projects/:project/domains…`, `/v6/domains/:host/config`, `/v2/user`; the platform API reaches it because its calls to `api.vercel.com` are redirected. Steered by specs: `POST /__dns {hostname, configured}`, `/__foreign {hostname}` (held on another account: TXT challenge), `/__txt {hostname}`, `/__script {method, hostname, pathIncludes?, responses}` (canned answers such as 429 or 500), `GET /__requests?hostname=&method=`, `GET /__domains`, `POST /__reset` |
| 3311 | second API instance with a platform domain | same database as 3301, started with `PLATFORM_DOMAIN=plataforma.e2e-ponteguai.com`, `VERCEL_API_TOKEN` / `VERCEL_PROJECT_ID` (calls to the fake above) and the same `FRONTEND_TRUST_TOKEN`; see below |
| 3312 | fake Clerk Backend API | the API's own `FakeClerk` (`src/modules/identity/infrastructure/testing`) as a process (`stack/fake-clerk.ts`): `GET /v1/users/:id` answers `publicMetadata.role = "admin"` for `user_e2e_platform_admin` only; the API reads it from there (calls to `api.clerk.com` are redirected) |

Decisions worth knowing:

- **Seed through the API.** A demo tenant (store `demo`, 30 products = 2 catalog pages) and a second store `catalogo-grande` (101 products = 5
  pages, for the numbered pager) are created over HTTP (no SQL). They are read-only for the specs that use them; every other test creates its own
  user, tenant, store, products and orders with `provision(...)`.
- **Uploads.** The API runs with `STORAGE_PROVIDER=local` (files under `.stack/uploads`) and `PUBLIC_API_URL=https://media.e2e.test`, so the local
  adapter publishes images at `https://media.e2e.test/v1/dev-uploads/<key>` (the storefront only renders https images; the adapter would otherwise
  publish `http://localhost`). Nothing listens on that origin, so the specs map it back to the API (`mediaToApi` for Node, `serveMedia(page)` for
  the browser, including PUT and the CORS preflight).
- **E-mail.** Buyer e-mails (order confirmation, shipment "enviado" / "entregue" / "problema") are asserted against the fake SMTP inbox;
  specs filter by their own unique buyer address.
- **Pagar.me, Clerk and Vercel.** None of their adapters has a base-URL setting (`new PagarmeGateway()`; `sk_test_*` goes to `sdx-api.pagar.me`). The stack
  therefore loads `stack/preload/redirect-fetch.mjs` into the API processes (`node --import`), which sends calls for `api.pagar.me` /
  `sdx-api.pagar.me` (`E2E_PAGARME_FAKE_URL`), `api.clerk.com` (`E2E_CLERK_FAKE_URL`, unset for the instance with real Clerk keys) and
  `api.vercel.com` (`E2E_VERCEL_FAKE_URL`, only the platform instance) to the fakes. Checkout therefore runs end to end: payment link created,
  buyer redirected to the (fake) payment page. No API file is touched.
- **Store test mode and the two fake keys.** A Pagar.me key starting with `sk_test_` puts a store in test mode: its public-checkout orders are
  test orders (`isTest`), excluded from revenue and the fee base, the storefront shows banners and is `noindex`. `e2e:up` therefore
  generates two keys in `e2e/.stack/state.json`: `pagarme.secretKey` is **live-shaped** (`sk_live_e2e_not_a_real_key`, the default of every
  spec, so the existing specs keep asserting live behavior: revenue, GMV, indexable storefront without banners) and `pagarme.testSecretKey`
  is `sk_test_...`. The fake Pagar.me accepts any Basic credentials and the preload redirects both hosts (`api.pagar.me` for live keys,
  `sdx-api.pagar.me` for sandbox keys), so both modes run end to end. **Convention:** `provision({ paymentsMode: 'live' | 'test' })`
  connects the fake gateway with the matching key and returns its webhook credentials as `shop.gateway`; omitted, the store has no
  gateway credentials at all (`paymentsMode: none`: live orders, no payment link: what most specs want). `connectGateway(stack, shop, mode = 'live')`
  does the same for an existing store (and switches modes by saving the other key). Only the specs named `test-mode` (storefront and API)
  use `'test'`. The axe specs run on stores without credentials, so no test banner adds noise. The storefront caches the profile for ~60 s,
  so a spec puts the store in its mode **before** the first visit (the API itself does not cache the profile; the specs still poll for
  `testMode` with a timeout rather than sleeping). Not covered: the **fee base** (the Stripe revenue-percentage line) needs the API
  with `STRIPE_SECRET_KEY`, plans and an active subscription, and the stack has no Stripe fake: `test-mode.api.spec.ts` has an explicitly
  skipped test with that reason (plus a check that `GET /billing` says `enabled: false`).
- **Refunds at the fake gateway.** `stack/fake-pagarme.ts` also holds provider orders that specs register (`POST /__orders {code,
  amountCents, method, refundMode}` returns the order and charge ids; `POST /__orders/:id/settle`; `GET /__orders/:id`; `GET
  /__refund-calls`) and answers `DELETE /core/v5/charges/ch_<id>` (full or partial `amount`) according to the order's `refundMode`:
  `sync` (default: `canceled`), `pending` (`pending_refund`, completed later by a webhook the spec posts), `reject` (422) or `error`
  (500); it also refuses to refund more than what is left. A boleto order answers like the real gateway (`refund_not_supported` on the API
  side). Webhooks are posted to `POST /v1/webhooks/pagarme/:storeId` with the Basic credentials returned when payments are enabled; event ids
  must be unique per run (the API de-duplicates them globally).
- **Platform domain and custom domains (Vercel).** Stores are reachable only at `<platform>/<slug>` (dev: `http://localhost:3302/<slug>`) or on an
  **active** custom domain; `<slug>.<platform>` and `<slug>.localhost` are not stores. The main API and the storefront run **without**
  `PLATFORM_DOMAIN` (the storefront's dev mode serves `localhost` in path mode; with a platform domain set it would treat `localhost` as a custom
  domain), so everything that exists only with a platform domain runs against a **second API instance** (port 3311, same database): resolve
  of names under the platform domain, "platform domain cannot be a custom domain" and CORS per origin (`tests/api/domains.api.spec.ts`). Custom
  domains are managed through Vercel's project-domains API: that instance runs the API's **real Vercel adapter** with `VERCEL_API_TOKEN` and
  `VERCEL_PROJECT_ID`, its calls to `api.vercel.com` redirected to `stack/fake-vercel.ts` (adapted from the fake in the API repo's adapter tests; no cross-repo
  import), while the main API has no `VERCEL_*` settings and so uses the **`development` provider** (add = pending, verify = active, nothing
  registered anywhere; one spec covers it). The spec flow: add (pending, `dnsInstructions` CNAME for a subdomain, A for an apex, a TXT
  `_vercel.<apex>` challenge first when the fake says the hostname is held on another account) -> verify while the fake's DNS is not configured
  (still pending, with a `statusReason`) -> `lib/domains.ts: setDnsConfigured` -> verify (active; only then does `resolve` return `custom_domain`).
  `addVerifiedDomain` is that flow, with no SQL. Also covered: removal detaches at Vercel first (a failing Vercel, scripted with
  `scriptVercel`, keeps the row and the retry works), Vercel 429 as a retriable 429 with `Retry-After`, 409 for a duplicate hostname (Vercel is not
  called), tenant isolation, and `GET /internal/domains/allowed` (the removed Caddy "ask") being 404. The storefront then serves that store
  for a request carrying the domain as `Host` (the specs use Playwright's `request` with a `host` header against port 3302: browsers cannot resolve
  arbitrary hosts), which exercises the proxy's custom-domain path through the main API's `resolve?host=`. Not covered: the storefront's own "unknown
  host under `PLATFORM_DOMAIN`" short-circuit (no API lookup) needs a storefront started with a platform domain; in dev the equivalent is
  `<slug>.localhost`, which the storefront classifies as invalid, and that is covered.
- **Platform admin.** The API decides who is a platform admin by asking Clerk's Backend API for the user's `publicMetadata.role`
  (`"admin"`; `PLATFORM_ADMIN_USER_IDS` is gone). The locally keyed API instances therefore have their calls to `api.clerk.com` redirected to the fake Clerk
  (`stack/fake-clerk.ts`, the API's own `FakeClerk`), which marks only `user_e2e_platform_admin` as admin. `e2e:up` creates that user through the
  signed webhook and the specs mint its token with the run's key (`userFor(state, ADMIN_CLERK_USER_ID)`). Everybody else gets **404** on
  `/v1/admin/*` (the admin API's existence is not revealed); admin calls must not send `x-tenant-id` (400). "Stuck" refunds are aged with
  SQL through the embedded Postgres owner connection (`lib/db.ts`, `ageRefund`), the only SQL in the specs: the API offers no way to make a
  refund 15 minutes old.
- **Rate limits.** The API throttles public routes per client IP (120 reads, 10 checkouts per minute). A whole suite from one machine
  would exceed that, so the storefront reaches the API through `stack/edge-proxy.ts`, which (like Caddy in production) sets
  `X-Forwarded-For` per request: a fresh address each time, or the one in `x-e2e-client-ip`. One spec uses that to exhaust the real
  checkout limit and checks the buyer-facing message. Fixtures that call the API directly send their own random address.
- **Trusted frontend.** `e2e:up` generates a random 60-character `FRONTEND_TRUST_TOKEN` per run (kept in `.stack/state.json` as
  `frontendTrustToken`) and gives it to both API instances; the storefront's Playwright config reads it from the state file and gives it to
  the dev storefront (server env), so the storefront's server-side calls take
  the trusted path (shared "trusted frontend" bucket, `FRONTEND_RATE_LIMIT_PER_MINUTE` left at its default 6000; the dev storefront has no
  trustworthy client address, so it sends the token without `X-Client-Ip`). `tests/api/rate-limit.api.spec.ts` (serial) pins the rules against
  the real stack. It talks to the API **directly** (port 3301, not through the edge, which would hide per-IP limits) with a fixed source: the API
  trusts one proxy hop, so a fixed `X-Forwarded-For` is a fixed client. Token only: 150 reads, no 429, and the source's own allowance untouched;
  a token with a malformed `X-Client-Ip`: same; no token: 120 answers then 429 with `Retry-After`; wrong, short or empty token, or `X-Client-Ip`
  alone, rotating `X-Client-Ip` values: same as no token; token + `X-Client-Ip`: one 120/min budget per visitor address (two addresses behind the
  same source do not share it, IPv6 spellings do); checkout with only the token still stops at 10/min. Each test uses its own source address and
  store; the token-only bucket is shared with the storefront suite's server-side calls (a few hundred requests here against 6000/min).
- **Next dev.** The frontends run with `next dev` (no build), started by their own Playwright config (`webServer`) on ports 3302 / 3303,
  never reusing a server that is already there. The storefront's `global.setup.ts` requests every storefront route once (plus a themed
  store and its `?preview=`) so the specs do not pay for compilation, and checks the expected status of each: a stale dev server that
  answers 404 for dynamic routes fails the start instead of the tests. `e2e:up` always begins by stopping whatever listens on its own ports
  (stale processes of an earlier run); it never deletes files in the other repositories. `next dev` keeps its cache in the repository's
  `.next/`, which `pnpm dev` also uses: do not run both at once.

## Conventions that keep the suite stable

- Locators by role, label and visible text (pt-BR); no sleeps (a lint rule forbids `waitForTimeout`, `pause` and `test.only`), only
  web-first assertions and `expect.toPass`.
- Per-test data: unique slugs and users created through the API; no test depends on another one, files and tests run in parallel.
- Every storefront test fails on `console.error` and uncaught exceptions. Tests that provoke a 4xx on purpose declare it
  (`test.use({ allowedConsoleErrors: /status of 404/ })`). The only global exceptions are `next dev` HMR chatter and React's
  "Connection closed." when a navigation cancels an RSC stream (dev only).
- Retries are off locally (so flakiness shows) and 2 on CI; the first retry records a trace.
- The storefront caches the profile for 60 s and products for 30 s: specs that change data through the API do it before the first
  visit of that (unique) store, or use `?preview=`.
- **Suspension is not instant on the storefront.** Because of that cache (and the proxy's 60 s slug cache), a store visited just before
  being suspended keeps rendering for up to ~60 s, and after reinstating it keeps answering 404 for up to ~2 minutes (measured). The
  browser specs therefore suspend before the first visit and verify the reinstatement at API level.
- Run `pnpm e2e:up` as a plain command or with `cmd /c "pnpm e2e:up > file 2>&1"`: piping it into `Out-File`/`Out-String` in
  PowerShell never returns, because the detached children inherit the pipe.
- If the storefront's warm-up times out (`/produto/<id>` answering 404 although the API has the product) or the web server never becomes
  ready with `GET /api/health 404` in its output, the storefront's `.next/dev` cache was left corrupt by a force-killed `next dev`: delete
  `..\ponteguai-storefront\.next\dev` (only that folder) and run again.
- `e2e:up` sometimes needs more than the 180 s it allows for the API to answer on a cold, busy machine (nothing in `.stack/logs/api.log`):
  run it again once nothing else is installing or compiling.

## Product observations from these specs (not fixed here)

None breaks the suite; each is covered by a spec that pins today's behavior.

1. **Suspension takes up to ~60 s to reach the public storefront and up to ~2 min to lift** (cache layers above; probe: suspend a store
   that was just visited, request `/<slug>` every 10 s: 200 until ~60 s, then 404; reinstate: 404 until ~2 min). The dashboard API blocks
   immediately. For an abuse case that is a long window; at least the admin screen could say so.
2. **`carrierCode` stays `null` for free-text carriers that the API recognises** ("Sedex", "PAC", "Mercado Livre"): tracking URL and code
   validation work, but the response does not say which carrier was matched.
3. **Unknown order token on the storefront (`/<slug>/pedido/<token>`) answered 404 on one server start and 200 ("Pedido não encontrado",
   `noindex`) on another** with the same code (`next dev`); the storefront's warm-up accepts both. A soft 404 is harmless for buyers but not for crawlers.
4. **Tracking codes are validated per carrier now** (400 `validation_error` with an example, `force: true` to override): specs written
   before that used placeholder codes such as `JD000111222` for Jadlog and broke; they now use well-formed codes.

## Known product bugs the suite documents

None at the moment. A product bug found by a spec is written as `test.fail(true, '<why>')` (it passes while the bug exists and fails when
it is fixed, the signal to delete the annotation). The three that were documented earlier (home page without `<title>`, no focus after a
server-side address error, unreadable preview banner on dark themes) were fixed in the storefront and the specs now assert the fixed behavior.

## Dashboard specs

`ponteguai-dashboard/e2e/specs/dashboard.spec.ts` covers: sign in with Clerk (`@clerk/testing`: `clerkSetup` in `global.setup.ts`, a testing token
and `clerk.signIn`), create a store (and the duplicate slug error), add a product and publish it (the **public catalog** then lists it),
**upload a product photo with the image uploader** (the browser PUT goes to the `https://media.e2e.test` origin, answered by `serveMedia` from the
API's local storage; the public catalog then serves its URL), **list products in pages** (totals, page size, previous/next, out-of-range page),
see a customer's order, mark it paid, create a shipment and set the tracking code (the **public order** then carries it), change the design in the
editor (the live-preview iframe gets a signed `?preview=` address; how the storefront renders it is the storefront's own e2e) and restore the
default, and invite and revoke a team member. Newer steps: **refund dialog** (partial manual refund of a hand-paid order: form, explicit
confirmation, outcome, refund history card, and the public order's refund), **Atividade** (list, "Reembolsos" filter, details, CSV download), the
**custom domain** flow (add a domain on the store's "Domínios" tab, the "Registros DNS para <host>" table with its CNAME row, "Verificar" -> active,
"Remover"; the dashboard's API instance has no Vercel settings, so the development provider activates it) and the **admin back-office** (section walk,
tenant search and the suspension dialog without suspending, pending-refund queue, cross-company audit; skipped unless `E2E_CLERK_USER_IS_ADMIN` is
set, and a test checks that a regular member sees no back-office). The **test-mode** step saves the stack's sandbox key on the "Pagamentos" tab (mode
badge, "Modo de teste" pill), checks the "Teste" badge of a new order in the list and on its page, walks the orders filter "Pedidos: todos / só reais /
só de teste", and saves the live key again (the "saiu do modo de teste" notice); the admin tenant step also expects each store's payments-mode badge.

They are skipped, with the reason printed (and no dashboard is started), unless `CLERK_PUBLISHABLE_KEY`, `CLERK_SECRET_KEY` and
`E2E_CLERK_USER_EMAIL` are set. To run them: create a Clerk **development** instance, a test user with an e-mail like `name+clerk_test@example.com`,
copy `.env.example` (this folder) into your environment, then `E2E_WITH_CLERK=1 pnpm e2e:backend:up` (needs `CLERK_JWT_KEY` too) and `pnpm e2e` in
`ponteguai-dashboard`. For the admin steps, give the test user `publicMetadata: { "role": "admin" }` in the Clerk dashboard (the API reads the role
from Clerk, within 30 s) and set `E2E_CLERK_USER_IS_ADMIN=1`.

**Honest status:** they type-check and lint, but they were written from the dashboard's source and have **never run**, not even against a
mock: the dashboard has no mode that bypasses Clerk (its middleware calls `auth.protect()` on everything but `/sign-in` and `/sign-up`),
and it must not be modified. Expect to adjust selectors on the first real run. The steps that used to open the storefront (the product, the photo,
the tracking and the refund banner) now assert the same facts through `GET /v1/public/...`, and the design-preview step only checks the iframe's
address: they are new and unexecuted too.

## CI

Each repository runs its own e2e in its own pipeline (job `e2e` of `.github/workflows/ci.yml`):

- **ponteguai-api**: Postgres service, `pnpm e2e:up`, `pnpm e2e`, `pnpm e2e:down`; `e2e:typecheck` and `e2e:lint` run in the `quality` job.
- **ponteguai-storefront**: checks out itself and `ponteguai-api` as siblings, installs both, typechecks and lints its e2e, installs Chromium,
  `pnpm e2e:backend:up`, `pnpm e2e` (Playwright starts `next dev`), `pnpm e2e:backend:down`.
- **ponteguai-dashboard**: the same, but the backend and the specs run only when the Clerk secrets are set (`CLERK_PUBLISHABLE_KEY`,
  `CLERK_SECRET_KEY`, `CLERK_JWT_KEY`, `E2E_CLERK_USER_EMAIL`); otherwise only typecheck and lint run.

The frontends' jobs need the **`REPOS_TOKEN`** secret (a token with read access to `ponteguai-api`: the default token only reaches the repository
that runs the job). They test against the API's `main` branch. A change to the API that breaks a frontend's e2e shows up in the frontend's pipeline
(or locally), and the API's own `pnpm e2e` is the contract suite, so run the frontends' e2e when changing what the API's `lib/` helpers rely on.

## Results

Local run on 2026-12-09 (Windows 11, Node 22, Chromium, `next dev`, a slow machine that was doing other work at the same time), after splitting the
old `ponteguai-e2e` repository:

- **API** (`pnpm e2e` in `ponteguai-api`): **97 passed**, 1 skipped (the fee-base test, which needs a Stripe fake), 1.4-1.9 min. Three admin specs
  changed from 403 to 404 for non-admins and the stack gained the fake Clerk, because the API now reads the admin role from Clerk (it had drifted
  from the old stack before the split).
- **Storefront** (`pnpm e2e` in `ponteguai-storefront`, 4 workers): 76 passed, 8 failed because the `next dev` server was slow (14.8 min instead of
  about 3): `page.goto` timeouts in themes, tracking and a11y, and three transient API 500s in themes. Re-running those files with 2 workers:
  themes and tracking-refunds **passed**; the a11y "catalog, search results and product page" spec takes 57.6 s here against a 60 s timeout (it passes
  with `--timeout 180000`). Retries are off locally; CI has 2.
- **Dashboard**: 16 skipped without Clerk, as designed; never run against Clerk (see above).

Before the split (last full run of the old repository: 181 passed = 84 storefront + 97 API, 17 skipped, 3.4-3.8 min on a faster machine). Prefer a
fresh `pnpm e2e:up` per run; the `next dev` storefront grows large over a long run and slows everything down.
