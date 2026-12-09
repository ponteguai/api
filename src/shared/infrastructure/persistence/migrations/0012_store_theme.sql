-- A store's custom design: a validated theme (colors, fonts, layout presets, hero and section texts).
-- Parsed again on read, so an outdated or hand-edited value can never break a storefront.
alter table stores add column theme jsonb
  check (theme is null or (jsonb_typeof(theme) = 'object' and pg_column_size(theme) <= 8192));
