-- Restores the columns' shape, not the dropped data (no row was ever written before this release).
DROP TABLE IF EXISTS shopify_privacy_requests;

ALTER TABLE shopify_inventory DROP COLUMN IF EXISTS updated_at_seconds;
ALTER TABLE shopify_customers DROP COLUMN IF EXISTS updated_at_seconds;
ALTER TABLE shopify_customers ADD COLUMN IF NOT EXISTS last_name TEXT NOT NULL DEFAULT '';
ALTER TABLE shopify_customers ADD COLUMN IF NOT EXISTS first_name TEXT NOT NULL DEFAULT '';
ALTER TABLE shopify_customers ADD COLUMN IF NOT EXISTS email TEXT NOT NULL DEFAULT '';

DROP INDEX IF EXISTS shopify_orders_by_customer;
ALTER TABLE shopify_orders DROP COLUMN IF EXISTS customer_id;
ALTER TABLE shopify_orders ADD COLUMN IF NOT EXISTS email TEXT NOT NULL DEFAULT '';

ALTER TABLE shopify_events ADD COLUMN IF NOT EXISTS payload JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE shopify_sync_state ALTER COLUMN scope DROP DEFAULT;
