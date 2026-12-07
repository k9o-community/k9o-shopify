CREATE TABLE shopify_events (
  webhook_id       TEXT PRIMARY KEY,
  event_type       TEXT NOT NULL,
  shop_domain      TEXT NOT NULL DEFAULT '',
  payload          JSONB NOT NULL,
  received_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX shopify_events_by_shop_received ON shopify_events (shop_domain, received_at DESC);
CREATE INDEX shopify_events_by_type ON shopify_events (event_type, received_at DESC);

CREATE TABLE shopify_orders (
  shop             TEXT NOT NULL,
  order_id         BIGINT NOT NULL,
  name             TEXT NOT NULL DEFAULT '',
  email            TEXT NOT NULL DEFAULT '',
  financial_status TEXT NOT NULL DEFAULT '',
  fulfillment_status TEXT NOT NULL DEFAULT '',
  total_price      TEXT NOT NULL DEFAULT '',
  currency         TEXT NOT NULL DEFAULT '',
  created_at_seconds BIGINT NOT NULL DEFAULT 0,
  updated_at_seconds BIGINT NOT NULL DEFAULT 0,
  last_event_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (shop, order_id)
);
CREATE INDEX shopify_orders_by_status ON shopify_orders (shop, financial_status, fulfillment_status);

CREATE TABLE shopify_products (
  shop             TEXT NOT NULL,
  product_id       BIGINT NOT NULL,
  title            TEXT NOT NULL DEFAULT '',
  vendor           TEXT NOT NULL DEFAULT '',
  product_type     TEXT NOT NULL DEFAULT '',
  status           TEXT NOT NULL DEFAULT '',
  created_at_seconds BIGINT NOT NULL DEFAULT 0,
  updated_at_seconds BIGINT NOT NULL DEFAULT 0,
  last_event_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (shop, product_id)
);

CREATE TABLE shopify_customers (
  shop             TEXT NOT NULL,
  customer_id      BIGINT NOT NULL,
  email            TEXT NOT NULL DEFAULT '',
  first_name       TEXT NOT NULL DEFAULT '',
  last_name        TEXT NOT NULL DEFAULT '',
  orders_count     INTEGER NOT NULL DEFAULT 0,
  state            TEXT NOT NULL DEFAULT '',
  last_event_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (shop, customer_id)
);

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

CREATE TABLE shopify_sync_state (
  shop             TEXT PRIMARY KEY,
  scope            TEXT NOT NULL,
  last_webhook_id  TEXT,
  last_event_received TIMESTAMPTZ,
  installed_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
