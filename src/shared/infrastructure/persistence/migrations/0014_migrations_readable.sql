-- Lets the runtime role read which migrations were applied, so GET /health/ready and `pnpm doctor` can verify that the
-- schema matches the code. Read-only, names only: no data lives in this table.
grant usage on schema migrations to platform_app;
grant select on migrations.applied to platform_app;
