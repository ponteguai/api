-- Custom domains now live on the Vercel project that hosts the storefront (Cloudflare for SaaS and the manual CNAME
-- check are gone), so the provider changes to `vercel` (or `development` when no Vercel project is configured, never
-- in production). `dns_records` keeps its column but now holds the instructions the tenant must follow:
-- [{ "type": "CNAME" | "A" | "TXT", "host": "...", "value": "...", "purpose": "..." }]. No new table, so no new RLS.

alter table store_domains drop constraint store_domains_provider_check;

-- Existing domains were never attached to the Vercel project: they go back to `pending` (the public side stops
-- resolving them) with no stale instructions, and the tenant's next "verify" attaches them and shows the new DNS records.
-- The table has FORCE ROW LEVEL SECURITY and a migration has no tenant scope, so it is relaxed for this statement only.
alter table store_domains no force row level security;
update store_domains
set provider = 'vercel',
    status = 'pending',
    provider_id = null,
    dns_records = '[]'::jsonb,
    verified_at = null,
    last_error = 'Domains are now hosted on Vercel: press verify to attach this domain and get the DNS records to set',
    updated_at = now()
where provider in ('manual', 'cloudflare');
alter table store_domains force row level security;

alter table store_domains add constraint store_domains_provider_check check (provider in ('vercel', 'development'));
