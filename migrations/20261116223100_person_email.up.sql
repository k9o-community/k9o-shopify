-- The person's email, as Shopify returns it, trimmed and lower-cased. It is the `contact` subject of the person tables;
-- Shopify's numeric customer id stays as an identifier column. Null when Shopify returns none.
ALTER TABLE shopify_customers ADD COLUMN email TEXT;
ALTER TABLE shopify_orders ADD COLUMN email TEXT;
ALTER TABLE shopify_privacy_requests ADD COLUMN email TEXT;
CREATE INDEX shopify_customers_by_email ON shopify_customers (email);
CREATE INDEX shopify_orders_by_email ON shopify_orders (email);
CREATE INDEX shopify_privacy_requests_by_email ON shopify_privacy_requests (email);
