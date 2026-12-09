-- The application connects as platform_app, which must never bypass RLS.
-- platform_owner (migrations) is a superuser only in this local dev image.
CREATE ROLE platform_app LOGIN PASSWORD 'platform_app' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
GRANT CONNECT ON DATABASE platform TO platform_app;
GRANT USAGE ON SCHEMA public TO platform_app;
