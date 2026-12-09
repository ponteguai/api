-- Store settings: public profile (used by storefronts), contact (shown publicly, and Reply-To of buyer e-mails)
-- and the extra browser origins allowed to call the public API for this store.

alter table stores
  add column description text check (description is null or char_length(description) <= 500),
  add column logo_url text check (logo_url is null or (char_length(logo_url) <= 500 and logo_url ~ '^https://')),
  add column primary_color text check (primary_color is null or primary_color ~ '^#[0-9a-fA-F]{6}$'),
  add column contact_email text check (contact_email is null or char_length(contact_email) <= 200),
  add column contact_phone text check (contact_phone is null or char_length(contact_phone) <= 30),
  add column allowed_origins text[] not null default '{}' check (cardinality(allowed_origins) <= 10);

-- Public order pages on a self-hosted frontend find the store through its allowed origin
create index stores_allowed_origins_idx on stores using gin (allowed_origins);
