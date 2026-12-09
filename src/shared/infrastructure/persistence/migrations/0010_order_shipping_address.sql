-- Delivery address of an order (captured at checkout or set by staff). The recipient is often not the buyer.
alter table orders add column shipping_address jsonb
  check (shipping_address is null or jsonb_typeof(shipping_address) = 'object');
