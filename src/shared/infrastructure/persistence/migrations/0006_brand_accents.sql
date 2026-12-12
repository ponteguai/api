-- Product brands compared ignoring accents as well as case ("Lancôme" = "Lancome" = "LANCOME"), for the brand filter, the
-- facets and the catalog search. Plain translate(): no extension. The expression must stay identical to `folded()` in
-- src/shared/infrastructure/persistence/product-catalog-sql.ts (same letter lists), or the planner cannot use the index.

drop index if exists products_tenant_brand_idx;

create index products_tenant_brand_folded_idx on products (
  tenant_id,
  lower(translate(brand, 'ÁÀÂÃÄÅáàâãäåÉÈÊËéèêëÍÌÎÏíìîïÓÒÔÕÖóòôõöÚÙÛÜúùûüÇçÑñÝýÿ', 'AAAAAAaaaaaaEEEEeeeeIIIIiiiiOOOOOoooooUUUUuuuuCcNnYyy'))
) where brand is not null;
