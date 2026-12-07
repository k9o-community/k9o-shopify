-- Schema correctness fix: drop shopify_checkouts (unused); create
-- shopify_inventory — per-variant inventory deltas with running balance.

DROP TABLE IF EXISTS shopify_checkouts;

CREATE TABLE shopify_inventory (
  shop                TEXT NOT NULL,
  inventory_item_id   BIGINT NOT NULL,
  location_id         BIGINT NOT NULL,
  variant_id          BIGINT NOT NULL DEFAULT 0,
  available           BIGINT NOT NULL DEFAULT 0,
  last_event_id       TEXT NOT NULL DEFAULT '',
  last_event_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (shop, inventory_item_id, location_id)
);
CREATE INDEX shopify_inventory_by_variant ON shopify_inventory (shop, variant_id);
