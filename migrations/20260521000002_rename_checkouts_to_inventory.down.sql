DROP TABLE IF EXISTS shopify_inventory;

CREATE TABLE shopify_checkouts (
  shop             TEXT NOT NULL,
  checkout_id      TEXT NOT NULL,
  email            TEXT NOT NULL DEFAULT '',
  total_price      TEXT NOT NULL DEFAULT '',
  currency         TEXT NOT NULL DEFAULT '',
  completed_at     TIMESTAMPTZ,
  last_event_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (shop, checkout_id)
);
