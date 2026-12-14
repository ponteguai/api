-- The store's own frontend gets an explicit "main address" (`external_frontend_url`) instead of being whichever
-- origin came first in `allowed_origins`; `allowed_origins` now only lists the origins that are "also allowed" to
-- call the public API, at most 3 (it used to be 10).
--
-- Existing stores keep working: their first origin becomes the main address and the next three stay as the extra
-- ones (a store that listed more than four origins loses the rest).

alter table stores add column external_frontend_url text;

-- `stores` has FORCE ROW LEVEL SECURITY and a migration has no tenant scope: unless the migration role bypasses RLS, the
-- update below would match no row and the constraint added after it would fail on every store that has origins. So the
-- policy is relaxed for this statement only (same as the store_domains update in 0001).
alter table stores no force row level security;
update stores
   set external_frontend_url = allowed_origins[1],
       allowed_origins = allowed_origins[2:4]
 where cardinality(allowed_origins) > 0;
alter table stores force row level security;

alter table stores drop constraint if exists stores_allowed_origins_check;
alter table stores add constraint stores_allowed_origins_check check (cardinality(allowed_origins) <= 3);
-- Extra origins only make sense next to a main address
alter table stores add constraint stores_extra_origins_need_main_check
  check (cardinality(allowed_origins) = 0 or external_frontend_url is not null);

create index stores_external_frontend_url_idx on stores (external_frontend_url) where external_frontend_url is not null;
