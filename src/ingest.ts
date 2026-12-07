/**
 * k9o-shopify — ingestDelivery: the stateless webhook ingest the packaged function runs.
 *
 * It is reached only for a delivery the platform gateway already verified (`webhook_ingress[signature_scheme=shopify]`,
 * HMAC-SHA256 base64 on `X-Shopify-Hmac-Sha256`, keyed with the per-install secret the operator entered in the Console).
 * No signature is checked and no secret is read here. The function holds no module state: everything it needs is in the
 * delivery and the per-dispatch client's `tables`.
 *
 * Idempotency (delivery is at-least-once and a throw is retried from the gateway outbox):
 *   - the key is the gateway's `deliveryId` (sha256 of path and signed body). `X-Shopify-Webhook-Id` is unsigned and
 *     is never a key;
 *   - the ledger row in `shopify_events` is written LAST, so a retry after a partial failure finds no ledger row and
 *     re-applies the entity writes, each of which is idempotent; a retry after full success finds the ledger row and
 *     returns `duplicate`.
 *
 * Ordering: Shopify does not order webhooks. An entity row is inserted if it is absent, then updated only where the
 * stored `updated_at_seconds` is older than the event's. Each statement is atomic and the pair converges on the
 * newest delivery in any order. (A delete that arrives before a late create is not remembered; the next update
 * restores the row.)
 *
 * What is stored: ids, totals, statuses, timestamps and the customer's email (trimmed, lower-cased; it is the `contact`
 * subject of the person tables). No name, phone or address, and no raw payload.
 * Privacy topics (`customers/redact`, `shop/redact`, `customers/data_request`) are answered on these tables.
 */
import { extractCustomerRow, extractInventoryRow, extractOrderRow, extractProductRow, extractRefundRow, normaliseWebhook, type NormalisedEvent } from "./webhook.ts";

type Row = Record<string, unknown>;
type Cond = { field: string; op: "eq" | "neq" | "lt" | "in"; value: unknown };

/** The slice of `k9o.tables` this ingest uses (structural, so tests inject a fake). */
export type IngestTables = {
  upsert(table: string, values: Row | Row[], opts: { conflictTarget: string[]; update?: string[] }): Promise<{ rowCount: number }>;
  query(table: string, filter: Cond[] | Row, opts?: { select?: string[]; limit?: number }): Promise<{ rows: Row[] }>;
  update(table: string, set: Row, filter: Cond[] | Row): Promise<{ rowCount: number }>;
  delete(table: string, filter: Cond[] | Row): Promise<{ rowCount: number }>;
};

export type IngestDelivery = {
  deliveryId: string;
  body: string;
  json?: unknown;
  receivedAt?: string;
  headers?: Record<string, string | string[] | undefined> | undefined;
};

export type IngestResult =
  | { status: "applied"; topic: string }
  | { status: "duplicate"; topic: string }
  | { status: "redacted"; topic: string }
  | { status: "recorded"; topic: string }
  | { status: "refused"; topic: string; reason: string }
  | { status: "rejected"; reason: string };

/** The full myshopify.com domain, the key of every table. Lowercase letters, digits and hyphens, 1 to 60 characters. */
const SHOP_RE = /^[a-z0-9][a-z0-9-]{0,59}\.myshopify\.com$/;
const PRIVACY_TOPICS = new Set(["customers/redact", "shop/redact", "customers/data_request"]);
const IN_CHUNK = 100;

function header(headers: IngestDelivery["headers"], name: string): string | undefined {
  if (!headers) return undefined;
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() !== name) continue;
    return Array.isArray(v) ? v[0] : v;
  }
  return undefined;
}

function parseBody(d: IngestDelivery): Record<string, unknown> | null {
  let v: unknown = d.json;
  if (v === undefined) {
    try {
      v = JSON.parse(d.body);
    } catch {
      return null;
    }
  }
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

const eq = (field: string, value: unknown): Cond => ({ field, op: "eq", value });

/** Insert the row if it is absent, then overwrite it only where the stored row is older than this event. */
async function putNewest(tables: IngestTables, table: string, keys: string[], row: Row, guard: string): Promise<void> {
  await tables.upsert(table, row, { conflictTarget: keys, update: [] });
  const set: Row = {};
  for (const [k, v] of Object.entries(row)) if (!keys.includes(k)) set[k] = v;
  await tables.update(table, set, [...keys.map((k) => eq(k, row[k])), { field: guard, op: "lt", value: row[guard] }]);
}

const iso = (ms: number): string => new Date(ms).toISOString();

/** Every row the shop has, in every table, including its sync state. */
async function redactShop(tables: IngestTables, shop: string): Promise<void> {
  for (const [table, col] of [
    ["shopify_orders", "shop"],
    ["shopify_products", "shop"],
    ["shopify_customers", "shop"],
    ["shopify_inventory", "shop"],
    ["shopify_privacy_requests", "shop"],
    ["shopify_events", "shop_domain"],
    ["shopify_sync_state", "shop"],
  ] as const) {
    await tables.delete(table, [eq(col, shop)]);
  }
}

async function redactCustomer(tables: IngestTables, shop: string, customerId: number, email: string | null, orderIds: number[]): Promise<void> {
  await tables.delete("shopify_customers", [eq("shop", shop), eq("customer_id", customerId)]);
  await tables.delete("shopify_privacy_requests", [eq("shop", shop), eq("customer_id", customerId)]);
  await tables.update("shopify_orders", { customer_id: 0, email: null }, [eq("shop", shop), eq("customer_id", customerId)]);
  if (email !== null) {
    await tables.delete("shopify_customers", [eq("shop", shop), eq("email", email)]);
    await tables.delete("shopify_privacy_requests", [eq("shop", shop), eq("email", email)]);
    await tables.update("shopify_orders", { customer_id: 0, email: null }, [eq("shop", shop), eq("email", email)]);
  }
  for (let i = 0; i < orderIds.length; i += IN_CHUNK) {
    await tables.update("shopify_orders", { customer_id: 0, email: null }, [
      eq("shop", shop),
      { field: "order_id", op: "in", value: orderIds.slice(i, i + IN_CHUNK) },
    ]);
  }
}

function refundedAmount(payload: Record<string, unknown>): number {
  const transactions = Array.isArray(payload["transactions"]) ? (payload["transactions"] as Array<Record<string, unknown>>) : [];
  let sum = 0;
  for (const t of transactions) {
    const n = parseFloat(String(t["amount"] ?? "0"));
    if (Number.isFinite(n)) sum += n;
  }
  return sum;
}

async function applyRefund(tables: IngestTables, event: NormalisedEvent): Promise<void> {
  const refund = extractRefundRow(event);
  if (refund === null || refund.orderId === 0) return;
  const parent = await tables.query("shopify_orders", [eq("shop", event.shopDomain), eq("order_id", refund.orderId)], {
    select: ["total_price"],
    limit: 1,
  });
  const total = parseFloat(String(parent.rows[0]?.["total_price"] ?? "0"));
  const amount = refundedAmount(event.payload);
  const whole = amount > 0 && total > 0 && amount >= total;
  // `updated_at_seconds` is left alone, so a later `orders/updated` from Shopify still wins.
  await tables.update(
    "shopify_orders",
    { financial_status: whole ? "refunded" : "partially_refunded" },
    [eq("shop", event.shopDomain), eq("order_id", refund.orderId), ...(whole ? [] : [{ field: "financial_status", op: "neq" as const, value: "refunded" }])],
  );
}

async function applyEntity(tables: IngestTables, event: NormalisedEvent, deliveryId: string): Promise<void> {
  const nowIso = iso(event.receivedAtMs);
  const shop = event.shopDomain;
  const order = extractOrderRow(event);
  if (order !== null && order.orderId > 0) {
    await putNewest(
      tables,
      "shopify_orders",
      ["shop", "order_id"],
      {
        shop,
        order_id: order.orderId,
        name: order.name,
        customer_id: order.customerId,
        email: order.email,
        financial_status: order.financialStatus,
        fulfillment_status: order.fulfillmentStatus,
        total_price: order.totalPrice,
        currency: order.currency,
        created_at_seconds: order.createdAtSeconds,
        updated_at_seconds: order.updatedAtSeconds,
        last_event_at: nowIso,
      },
      "updated_at_seconds",
    );
    return;
  }
  const product = extractProductRow(event);
  if (product !== null && product.productId > 0) {
    if (event.eventType === "products/delete") {
      await tables.delete("shopify_products", [eq("shop", shop), eq("product_id", product.productId)]);
      return;
    }
    await putNewest(
      tables,
      "shopify_products",
      ["shop", "product_id"],
      {
        shop,
        product_id: product.productId,
        title: product.title,
        vendor: product.vendor,
        product_type: product.productType,
        status: product.status,
        created_at_seconds: product.createdAtSeconds,
        updated_at_seconds: product.updatedAtSeconds,
        last_event_at: nowIso,
      },
      "updated_at_seconds",
    );
    return;
  }
  const customer = extractCustomerRow(event);
  if (customer !== null && customer.customerId > 0) {
    if (event.eventType === "customers/delete") {
      await tables.delete("shopify_customers", [eq("shop", shop), eq("customer_id", customer.customerId)]);
      return;
    }
    await putNewest(
      tables,
      "shopify_customers",
      ["shop", "customer_id"],
      { shop, customer_id: customer.customerId, email: customer.email, orders_count: customer.ordersCount, state: customer.state, updated_at_seconds: customer.updatedAtSeconds, last_event_at: nowIso },
      "updated_at_seconds",
    );
    return;
  }
  const inventory = extractInventoryRow(event);
  if (inventory !== null && inventory.inventoryItemId > 0) {
    await putNewest(
      tables,
      "shopify_inventory",
      ["shop", "inventory_item_id", "location_id"],
      {
        shop,
        inventory_item_id: inventory.inventoryItemId,
        location_id: inventory.locationId,
        available: inventory.available,
        last_event_id: deliveryId,
        updated_at_seconds: inventory.updatedAtSeconds,
        last_event_at: nowIso,
      },
      "updated_at_seconds",
    );
    return;
  }
  if (event.eventType === "refunds/create") await applyRefund(tables, event);
}

export async function ingestDelivery(delivery: IngestDelivery, tables: IngestTables): Promise<IngestResult> {
  const body = parseBody(delivery);
  if (body === null) return { status: "rejected", reason: "the body is not a JSON object" };

  const topic = (header(delivery.headers, "x-shopify-topic") ?? "").trim();
  const headerShop = (header(delivery.headers, "x-shopify-shop-domain") ?? "").trim().toLowerCase();

  // The body is signed and the header is not. A privacy topic names the shop in its body, and a header that
  // disagrees is refused rather than trusted.
  let shop = headerShop;
  if (PRIVACY_TOPICS.has(topic)) {
    const bodyShop = typeof body["shop_domain"] === "string" ? body["shop_domain"].trim().toLowerCase() : "";
    if (bodyShop === "") return { status: "rejected", reason: "a privacy webhook without a shop_domain in its body" };
    if (headerShop !== "" && headerShop !== bodyShop) return { status: "rejected", reason: "the shop domain header disagrees with the signed body" };
    shop = bodyShop;
  }
  if (!SHOP_RE.test(shop)) return { status: "rejected", reason: "the shop domain is missing or is not a myshopify.com domain" };

  const receivedMs = delivery.receivedAt !== undefined && Number.isFinite(Date.parse(delivery.receivedAt)) ? Date.parse(delivery.receivedAt) : Date.now();
  const event = normaliseWebhook(topic, header(delivery.headers, "x-shopify-webhook-id"), shop, body);
  event.receivedAtMs = receivedMs;

  // Privacy topics first: they work on a revoked shop, and shop/redact leaves no ledger row behind.
  if (topic === "shop/redact") {
    await redactShop(tables, shop);
    return { status: "redacted", topic };
  }
  if (topic === "customers/redact") {
    if (event.customerId === 0) return { status: "rejected", reason: "customers/redact without a customer id" };
    const orders = Array.isArray(body["orders_to_redact"]) ? (body["orders_to_redact"] as unknown[]).map(Number).filter((n) => Number.isFinite(n) && n > 0) : [];
    await redactCustomer(tables, shop, event.customerId, event.customerEmail, orders);
    return { status: "redacted", topic };
  }
  if (topic === "customers/data_request") {
    const request = body["data_request"] as Record<string, unknown> | null | undefined;
    await tables.upsert(
      "shopify_privacy_requests",
      { request_id: delivery.deliveryId, shop, kind: topic, customer_id: event.customerId, email: event.customerEmail, shopify_request_id: Number(request?.["id"] ?? 0) || 0, received_at: iso(receivedMs) },
      { conflictTarget: ["request_id"], update: [] },
    );
    return { status: "recorded", topic };
  }

  const seen = await tables.query("shopify_events", [eq("webhook_id", delivery.deliveryId)], { select: ["webhook_id"], limit: 1 });
  if (seen.rows.length > 0) return { status: "duplicate", topic };

  const state = await tables.query("shopify_sync_state", [eq("shop", shop)], { select: ["install_status"], limit: 1 });
  if (state.rows[0]?.["install_status"] === "revoked") return { status: "refused", topic, reason: "the app was uninstalled from this shop" };

  await tables.upsert("shopify_sync_state", { shop, scope: "" }, { conflictTarget: ["shop"], update: [] });

  if (event.eventType === "app/uninstalled") {
    await tables.update("shopify_sync_state", { install_status: "revoked" }, [eq("shop", shop)]);
  } else {
    await applyEntity(tables, event, delivery.deliveryId);
  }

  await tables.update("shopify_sync_state", { last_webhook_id: delivery.deliveryId, last_event_received: iso(receivedMs) }, [eq("shop", shop)]);
  await tables.upsert(
    "shopify_events",
    { webhook_id: delivery.deliveryId, event_type: event.eventType, shop_domain: shop, received_at: iso(receivedMs) },
    { conflictTarget: ["webhook_id"], update: [] },
  );
  return { status: "applied", topic };
}
