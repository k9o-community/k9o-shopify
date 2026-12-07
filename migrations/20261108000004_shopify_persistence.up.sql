-- Verified webhooks are persisted into these tables.
-- No function, trigger or procedure: the platform refuses persisted code in extension migrations.

-- The sync-state row is created by the first verified delivery, not by an install in the extension.
ALTER TABLE shopify_sync_state ALTER COLUMN scope SET DEFAULT '';

-- Keep ids, totals, statuses and timestamps. Names, emails, phone numbers and addresses are not stored.
-- The raw payload is not stored either: a redact cannot reliably clean a JSON copy.
ALTER TABLE shopify_events DROP COLUMN IF EXISTS payload;

ALTER TABLE shopify_orders DROP COLUMN IF EXISTS email;
ALTER TABLE shopify_orders ADD COLUMN IF NOT EXISTS customer_id BIGINT NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS shopify_orders_by_customer ON shopify_orders (shop, customer_id);

ALTER TABLE shopify_customers DROP COLUMN IF EXISTS email;
ALTER TABLE shopify_customers DROP COLUMN IF EXISTS first_name;
ALTER TABLE shopify_customers DROP COLUMN IF EXISTS last_name;
-- Shopify does not order webhooks; a row is overwritten only by a delivery newer than the one it holds.
ALTER TABLE shopify_customers ADD COLUMN IF NOT EXISTS updated_at_seconds BIGINT NOT NULL DEFAULT 0;
ALTER TABLE shopify_inventory ADD COLUMN IF NOT EXISTS updated_at_seconds BIGINT NOT NULL DEFAULT 0;

-- A `customers/data_request` is recorded for the operator; nothing is exported by the extension itself.
CREATE TABLE IF NOT EXISTS shopify_privacy_requests (
  request_id          TEXT PRIMARY KEY,
  shop                TEXT NOT NULL,
  kind                TEXT NOT NULL,
  customer_id         BIGINT NOT NULL DEFAULT 0,
  shopify_request_id  BIGINT NOT NULL DEFAULT 0,
  received_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS shopify_privacy_requests_by_shop ON shopify_privacy_requests (shop, received_at DESC);
