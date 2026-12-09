# Ponteguai API — Copilot instructions

`ponteguai-api` is the multi-tenant backend of Ponteguai (NestJS, hexagonal architecture, PostgreSQL + Drizzle with **forced row-level security**, Clerk authentication): catalog, orders with several shipments, tenants' own Pagar.me credentials (the platform never holds funds), public storefront endpoints, WhatsApp AI agents, Stripe subscriptions, an authenticated MCP server and a platform-owner back-office API. It stores **payment credentials and personal data**: the security rules below are non-negotiable.

Read the [README](../README.md) (architecture, authentication, key management, audit log) before larger changes. Platform docs (architecture, deploy, env matrix) live in `ponteguai-infra/docs`.

## Architecture and placement (hexagonal)

| What it does | Where it goes |
|---|---|
| Entity or rule, no framework imports, no I/O | `src/modules/<module>/domain/` |
| Use case + the ports it needs (repositories, gateways) | `src/modules/<module>/application/` |
| Drizzle adapters, external APIs, controllers, OpenAPI fragments | `src/modules/<module>/infrastructure/` |
| Wiring | `src/modules/<module>/<module>.module.ts` |
| Rules/ports/infrastructure shared by modules (config, crypto, persistence, http) | `src/shared/{domain,application,infrastructure}/` |
| Command line tools | `src/cli/` (the only place besides migrations where `console` is allowed) |

- Controllers only translate HTTP to a use case and back; business rules never live in controllers or adapters. Use cases depend on ports, never on adapters.
- Errors are domain errors (`src/shared/domain/errors`) mapped by the global filter; never leak internals to clients.
- Logging goes through the pino logger (`no-console` is an error). Never log secrets, tokens, order tokens, e-mails or other personal data; central redaction is a safety net, not a licence.
- Money is **integer cents**; dates are ISO.

## Language

English for code, identifiers, routes, commit messages, docs and API messages. Brazilian Portuguese only where the API already localizes content for buyers (e-mail templates).

## Security (non-negotiable)

- **Every tenant table enables and forces RLS** with a tenant policy (a `*_system_read` policy only when truly needed). The runtime connects as `platform_app`, migrations run as the owner (`DATABASE_MIGRATION_URL`). Never add permissive policies or bypass the tenant scope.
- Every endpoint is authorized (`@Permission`) and tenant-scoped. Platform admin = the Clerk user's `publicMetadata.role === "admin"` read through the Backend API (never from the token, a header or `unsafeMetadata`); non-admins get **404** on `/v1/admin/*`.
- Secrets (gateway keys, webhook secrets, channel credentials) are written and read only through the secret vault (envelope encryption, KEK from `KEK_PROVIDER`); tokens and passwords are stored as hashes. Never add a column that stores them in plaintext.
- Webhooks: verify the signature first, then de-duplicate by event id, then process; return 5xx on processing failure so the provider retries.
- Public routes are rate limited per client IP (`RateLimiter`); costly or money-moving routes fail **closed** when Redis is down, cheap reads fail open.
- Never commit `.env*` files except `.env.example`.

## Persistence and migrations

- SQL-first: a **new** numbered file `src/shared/infrastructure/persistence/migrations/00NN_<snake_case>.sql` (never edit an applied one), mirrored in `schema.ts`; expand/contract so the previous version keeps running against the new schema.
- New tenant tables: RLS enabled and forced, tenant policy, tests in the database suite (`TEST_DATABASE_URL`).

## OpenAPI and the other repositories

- `openapi/public.json` and `openapi/dashboard.json` are generated (`pnpm openapi:export`) and committed; CI runs `pnpm openapi:check`. Changing a contract means: export, commit, then `pnpm docs:sync-specs` in `ponteguai-storefront` (it serves the public documentation site) and the matching change in the dashboard/storefront/mcp.
- Breaking HTTP changes ship under a **new prefix** (`/v2`), never inside `/v1`. Unversioned operational URLs (`/health`, `/webhooks/*`) stay stable.

## Configuration

A new env var goes in `src/shared/infrastructure/config/env.ts` (zod), `.env.example`, and in `ponteguai-infra` (`compose/.env.example`, `compose/docker-compose.yml`, `docs/env-matrix.md`). Retired variables stay accepted and are reported by `deprecatedEnvWarnings`; they never fail a boot. The release identifier is **not** configurable: it is the `package.json` version (`src/shared/infrastructure/config/version.ts`). The language model is reached through the **Vercel AI Gateway** by default (`LLM_API_URL`, `LLM_MODEL` as `provider/model`, key in `LLM_API_KEY`); any other OpenAI-compatible endpoint works by changing those variables, and the Gateway host rejects a model id without a provider prefix at boot.

## Tests

- `node:test` files `*.test.ts` next to the code; the database suite runs when `TEST_DATABASE_URL` points at a migrated database (as `platform_app`). New behaviour gets tests, including failure paths.
- `e2e/` is the Playwright API-contract suite and the **shared backend harness** (`e2e/lib`, `e2e/stack`) that the storefront's and the dashboard's own `e2e/` import through `e2e/lib/index.ts`. Keep `lib/` browser-free (never import `@playwright/test` there). See `e2e/README.md`.

## Validation (run before saying "done")

1. `pnpm typecheck` and `pnpm lint` — zero errors.
2. `pnpm test` (plus the database suite when persistence changed; `pnpm test:coverage` thresholds are enforced in CI).
3. `pnpm openapi:check` after any controller/OpenAPI change.
4. `pnpm e2e:typecheck` and `pnpm e2e:lint` after touching `e2e/`; `pnpm e2e:up` then `pnpm e2e` after changes the contract suite covers.

Never use `as any`, `@ts-ignore` or `eslint-disable` without a one-line reason.

## Keep docs and config in sync (same change)

| Changed | Update |
|---|---|
| Env var added/removed | `.env.example` + `ponteguai-infra` compose and `docs/env-matrix.md` |
| Endpoint / schema | OpenAPI export + README + `pnpm docs:sync-specs` in `ponteguai-storefront` (documentation site) |
| Migration | `schema.ts` + README if it changes behaviour |
| MCP tool | README tool table (the documentation site's tests in `ponteguai-storefront` compare it) |
| Anything user-visible | `CHANGELOG.md` + `package.json` version (see below) |

## Versioning

SemVer + Keep a Changelog: every user-facing change bumps `package.json` and adds a matching top entry `## [x.y.z] - YYYY-MM-DD` (`Added`/`Changed`/`Fixed`/`Security`/`Removed`) in `CHANGELOG.md`; the two always agree and there is no `Unreleased` section. **The `package.json` version is the single source of truth** (logs, Sentry release, MCP server info, Docker tag, GitHub release): never hard-code a version or read it from an env var. Breaking changes and new or changed env vars are listed explicitly.

- **MAJOR** for a breaking change of a public contract, **MINOR** for additive endpoints/fields and migrations, **PATCH** for fixes.
- Before bumping, check whether the current version is already released (`git tag --sort=-creatordate`, tags are `vX.Y.Z`). **Released**: start a new version under a new heading at the top; never add bullets to a released entry. **Not released yet**: keep the version and add bullets to its entry (raise it only if the change needs a bigger bump).
- `scripts/check-release.mjs` (CI job "Version & CHANGELOG" on PRs to `main`) fails when `package.json`, the top changelog entry and the tags disagree. `release-pr.yml` opens/updates the `dev` → `main` PR when `CHANGELOG.md` changes on `dev`; merging it runs `release.yml`, which tags `vX.Y.Z` and publishes the GitHub release.

## Editing rules

- Minimal, scoped changes; no drive-by refactors. Remove dead imports/code immediately.
- Comments only for non-obvious constraints, one short line.
- Conventional Commits (`feat:`, `fix:`, `docs:`, `chore:`, `refactor:`, `test:`, `ci:`). Commits made with an AI assistant carry `Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>`.
- Never revert user changes or run destructive git commands unless asked.

## Working as the Copilot coding agent (issues → PRs)

- Branch from `dev`; PRs target `dev` (never `main`). Title in English, imperative.
- Restate the acceptance criteria from the issue as a checklist in the PR body; finish by ticking it and listing the validation commands you ran with their results.
- If the issue is ambiguous or touches RLS, encryption, billing or authentication in a way not covered here, open the PR as draft and ask in the description instead of guessing.
