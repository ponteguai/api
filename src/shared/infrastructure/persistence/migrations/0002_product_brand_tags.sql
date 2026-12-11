-- Product brand and tags: optional brand (shown and filtered case-insensitively) and free lowercase tags, for catalog
-- filters and facets on the dashboard and the public storefront API. Additive: older API versions ignore both columns.

alter table products
  add column brand text check (brand is null or char_length(brand) between 1 and 80),
  add column tags text[] not null default '{}' check (cardinality(tags) <= 20);

create index products_tenant_brand_idx on products (tenant_id, lower(brand)) where brand is not null;
create index products_tags_idx on products using gin (tags);
