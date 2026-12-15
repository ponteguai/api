-- Banners of a store's home page: an ordered list (at most 6, enforced by the application) kept on the store itself,
-- each with its pictures, optional text and link, and an optional schedule. Adding a column needs no policy change.

alter table stores add column banners jsonb not null default '[]'::jsonb;
alter table stores add constraint stores_banners_is_array_check check (jsonb_typeof(banners) = 'array');
