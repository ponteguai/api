-- LGPD: erasure of a customer's personal data (the buyer's own request, served by the company).
--
-- A customer is never deleted: orders and payments are kept for the company's fiscal and legal obligations, so the row stays
-- (and the order foreign keys with it) but is anonymized. `erased_at` marks the anonymization: such a customer is not found by
-- phone or e-mail any more and cannot be edited. Everything else that identifies the person (delivery address, order notes,
-- shipment contacts, the order tracking token, WhatsApp conversations and their messages, custom order requests) is cleared or
-- deleted by the application in one transaction.

alter table customers add column erased_at timestamptz;
