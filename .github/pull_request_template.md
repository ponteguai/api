## What and why

<!-- What changes, and the problem it solves. Link the issue if there is one. -->

## How it was verified

- [ ] `pnpm typecheck`
- [ ] `pnpm lint`
- [ ] `pnpm test` (and the database suite with `TEST_DATABASE_URL` when persistence changed)
- [ ] New behavior has tests, including failure paths

## Checklist

- [ ] New tenant tables enable and force RLS (tenant policy; a `*_system_read` policy only when truly needed)
- [ ] New endpoints are authorized (`@Permission`) and tenant-scoped
- [ ] No secrets, tokens, order tokens or personal data in code, logs or error messages
- [ ] Migrations are SQL-first, numbered, and mirrored in `schema.ts`
- [ ] README, `.env.example`, `CHANGELOG.md` and the `package.json` version updated when behavior or configuration changed (`node scripts/check-release.mjs` passes)

## Risk and rollout

<!-- Migrations, new env vars, behavior changes visible to the dashboard/storefront, how to roll back. -->
