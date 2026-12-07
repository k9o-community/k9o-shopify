DROP INDEX IF EXISTS shopify_privacy_requests_by_email;
DROP INDEX IF EXISTS shopify_orders_by_email;
DROP INDEX IF EXISTS shopify_customers_by_email;
ALTER TABLE shopify_privacy_requests DROP COLUMN IF EXISTS email;
ALTER TABLE shopify_orders DROP COLUMN IF EXISTS email;
ALTER TABLE shopify_customers DROP COLUMN IF EXISTS email;
