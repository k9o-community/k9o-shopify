/**
 * k9o-shopify — webhook normalisation.
 *
 * The platform gateway verifies `X-Shopify-Hmac-Sha256` (HMAC-SHA256 over the raw body, base64, keyed with the app's
 * client secret held by the platform) before a delivery reaches the function. Nothing here checks a signature or
 * holds a secret.
 *
 * The delivery carries these headers (the gateway forwards them for the `shopify` scheme; they are NOT signed):
 *   X-Shopify-Shop-Domain — the shop's myshopify.com domain
 *   X-Shopify-Topic       — event topic, e.g. "orders/create"
 *   X-Shopify-Webhook-Id  — trace only; the idempotency key is the gateway's delivery id
 *
 * The topic is on the header, not in the body.
 */

export type ShopifyEventType =
  | "orders/create"
  | "orders/updated"
  | "orders/paid"
  | "orders/cancelled"
  | "orders/fulfilled"
  | "products/create"
  | "products/update"
  | "products/delete"
  | "customers/create"
  | "customers/update"
  | "customers/delete"
  | "inventory_levels/update"
  | "refunds/create"
  | "app/uninstalled"
  | "customers/redact"
  | "shop/redact"
  | "customers/data_request"
  | "ping"
  | "unknown";

export type NormalisedEvent = {
  eventType: ShopifyEventType;
  webhookId: string;
  shopDomain: string;
  orderId: number;
  productId: number;
  customerId: number;
  /** The customer's email on a privacy topic (trimmed, lower-cased), or null. */
  customerEmail: string | null;
  inventoryItemId: number;
  refundId: number;
  payload: Record<string, unknown>;
  receivedAtMs: number;
};

export type OrderRow = {
  shop: string;
  orderId: number;
  name: string;
  customerId: number;
  /** The buyer's email as Shopify returns it, trimmed and lower-cased; null when none comes back. */
  email: string | null;
  financialStatus: string;
  fulfillmentStatus: string;
  totalPrice: string;
  currency: string;
  createdAtSeconds: number;
  updatedAtSeconds: number;
  lastEventAtMs: number;
};

export type ProductRow = {
  shop: string;
  productId: number;
  title: string;
  vendor: string;
  productType: string;
  status: string;
  createdAtSeconds: number;
  updatedAtSeconds: number;
  lastEventAtMs: number;
};

export type CustomerRow = {
  shop: string;
  customerId: number;
  /** The customer's email, trimmed and lower-cased; null when none comes back. */
  email: string | null;
  ordersCount: number;
  state: string;
  updatedAtSeconds: number;
  lastEventAtMs: number;
};

export type InventoryRow = {
  shop: string;
  inventoryItemId: number;
  locationId: number;
  variantId: number;
  available: number;
  lastEventId: string;
  updatedAtSeconds: number;
  lastEventAtMs: number;
};

export type RefundRow = {
  shop: string;
  refundId: number;
  orderId: number;
  note: string;
  totalRefunded: string;
  currency: string;
  createdAtSeconds: number;
  lastEventAtMs: number;
};

/** A stored email is trimmed and lower-cased; anything that is not a non-empty string is null. */
export function normaliseEmail(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const v = value.trim().toLowerCase();
  return v === "" ? null : v;
}

const KNOWN_EVENT_TYPES = new Set<string>([
  "orders/create",
  "orders/updated",
  "orders/paid",
  "orders/cancelled",
  "orders/fulfilled",
  "products/create",
  "products/update",
  "products/delete",
  "customers/create",
  "customers/update",
  "customers/delete",
  "inventory_levels/update",
  "refunds/create",
  "app/uninstalled",
  "customers/redact",
  "shop/redact",
  "customers/data_request",
  "ping",
]);

export function normaliseWebhook(
  topicHeader: string | undefined,
  webhookIdHeader: string | undefined,
  shopDomainHeader: string | undefined,
  body: Record<string, unknown>,
): NormalisedEvent {
  const topic = (topicHeader ?? "").trim();
  const eventType: ShopifyEventType = (KNOWN_EVENT_TYPES.has(topic) ? topic : "unknown") as ShopifyEventType;

  const bodyId = Number(body["id"] ?? 0);
  const isOrder = topic.startsWith("orders/");
  const isProduct = topic.startsWith("products/");
  const isCustomer = topic === "customers/create" || topic === "customers/update" || topic === "customers/delete";
  const isPrivacyCustomer = topic === "customers/redact" || topic === "customers/data_request";
  const isInventory = topic === "inventory_levels/update";
  const isRefund = topic === "refunds/create";

  return {
    eventType,
    webhookId: String(webhookIdHeader ?? ""),
    shopDomain: String(shopDomainHeader ?? ""),
    orderId: isOrder ? bodyId : isRefund ? Number(body["order_id"] ?? 0) : 0,
    productId: isProduct ? bodyId : 0,
    customerId: isCustomer
      ? bodyId
      : isPrivacyCustomer
        ? Number((body["customer"] as Record<string, unknown> | null | undefined)?.["id"] ?? 0) || 0
        : 0,
    customerEmail: isPrivacyCustomer ? normaliseEmail((body["customer"] as Record<string, unknown> | null | undefined)?.["email"]) : null,
    inventoryItemId: isInventory ? Number(body["inventory_item_id"] ?? 0) : 0,
    refundId: isRefund ? bodyId : 0,
    payload: body,
    receivedAtMs: Date.now(),
  };
}

export function extractOrderRow(event: NormalisedEvent): OrderRow | null {
  if (!event.eventType.startsWith("orders/")) return null;
  const p = event.payload;
  return {
    shop: event.shopDomain,
    orderId: event.orderId,
    name: String(p["name"] ?? ""),
    customerId: Number((p["customer"] as Record<string, unknown> | null | undefined)?.["id"] ?? 0) || 0,
    email: normaliseEmail(p["email"] ?? p["contact_email"] ?? (p["customer"] as Record<string, unknown> | null | undefined)?.["email"]),
    financialStatus: String(p["financial_status"] ?? ""),
    fulfillmentStatus: String(p["fulfillment_status"] ?? ""),
    totalPrice: String(p["total_price"] ?? ""),
    currency: String(p["currency"] ?? ""),
    createdAtSeconds: parseIsoToSeconds(p["created_at"]),
    updatedAtSeconds: parseIsoToSeconds(p["updated_at"]),
    lastEventAtMs: event.receivedAtMs,
  };
}

export function extractProductRow(event: NormalisedEvent): ProductRow | null {
  if (!event.eventType.startsWith("products/")) return null;
  const p = event.payload;
  return {
    shop: event.shopDomain,
    productId: event.productId,
    title: String(p["title"] ?? ""),
    vendor: String(p["vendor"] ?? ""),
    productType: String(p["product_type"] ?? ""),
    status: String(p["status"] ?? ""),
    createdAtSeconds: parseIsoToSeconds(p["created_at"]),
    updatedAtSeconds: parseIsoToSeconds(p["updated_at"]),
    lastEventAtMs: event.receivedAtMs,
  };
}

export function extractCustomerRow(event: NormalisedEvent): CustomerRow | null {
  if (event.eventType !== "customers/create" && event.eventType !== "customers/update" && event.eventType !== "customers/delete") return null;
  const p = event.payload;
  return {
    shop: event.shopDomain,
    customerId: event.customerId,
    email: normaliseEmail(p["email"]),
    ordersCount: Number(p["orders_count"] ?? 0),
    state: String(p["state"] ?? ""),
    updatedAtSeconds: parseIsoToSeconds(p["updated_at"]),
    lastEventAtMs: event.receivedAtMs,
  };
}

export function extractInventoryRow(event: NormalisedEvent): InventoryRow | null {
  if (event.eventType !== "inventory_levels/update") return null;
  const p = event.payload;
  return {
    shop: event.shopDomain,
    inventoryItemId: event.inventoryItemId,
    locationId: Number(p["location_id"] ?? 0),
    variantId: Number(p["variant_id"] ?? 0),
    available: Number(p["available"] ?? 0),
    lastEventId: event.webhookId,
    updatedAtSeconds: parseIsoToSeconds(p["updated_at"]),
    lastEventAtMs: event.receivedAtMs,
  };
}

export function extractRefundRow(event: NormalisedEvent): RefundRow | null {
  if (event.eventType !== "refunds/create") return null;
  const p = event.payload;
  const transactions = Array.isArray(p["transactions"]) ? (p["transactions"] as Array<Record<string, unknown>>) : [];
  let totalRefunded = "";
  let currency = "";
  if (transactions.length > 0) {
    const t0 = transactions[0]!;
    totalRefunded = String(t0["amount"] ?? "");
    currency = String(t0["currency"] ?? "");
  }
  return {
    shop: event.shopDomain,
    refundId: event.refundId,
    orderId: event.orderId,
    note: String(p["note"] ?? ""),
    totalRefunded,
    currency,
    createdAtSeconds: parseIsoToSeconds(p["created_at"]),
    lastEventAtMs: event.receivedAtMs,
  };
}

function parseIsoToSeconds(value: unknown): number {
  if (typeof value !== "string" || !value) return 0;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0;
}
