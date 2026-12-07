import { describe, expect, test, beforeEach } from "bun:test";
import { manifest } from "../manifest.ts";
import { processEvent, normaliseWebhook } from "../src/main.ts";
import {
  extractOrderRow,
  extractProductRow,
  extractCustomerRow,
  extractInventoryRow,
  extractRefundRow,
  type NormalisedEvent,
} from "../src/webhook.ts";
import { ShopifyError, SHOPIFY_ERROR_META } from "../src/errors.ts";
import { deriveOrderAuditEvent } from "../src/audit.ts";
import { shouldGateRefund, shouldGateInventory, type McThresholds } from "../src/outbound.ts";
import { backfillEntity } from "../src/backfill.ts";
import { outbound, type OrderCreateRequest } from "../src/outbound.ts";
import { sync } from "../src/sync.ts";
import { createExtensionClient as _createExtensionClient } from "@k9o/extension-runtime";

// The egress proxy marks every pass-through of an UPSTREAM response (`x-k9o-egress: proxied`); the SDK
// throws an unmarked non-2xx as a proxy-originated KError instead. These mocks stand in for the proxy
// AND the upstream, so mark each response the way the real proxy would.
const sends: { role: string; method: string; path: string; headers?: Record<string, string>; body?: string }[] = [];
const createExtensionClient: typeof _createExtensionClient = (opts) => {
  const fetchFn = opts?.fetchFn;
  if (fetchFn === undefined) return _createExtensionClient(opts);
  const marked = (async (...a: Parameters<typeof fetch>) => {
    const res = await fetchFn(...a);
    if (res.headers.has("x-k9o-egress")) return res;
    const headers = new Headers(res.headers);
    headers.set("x-k9o-egress", "proxied");
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  }) as typeof fetch;
  const client = _createExtensionClient({ ...opts, fetchFn: marked });
  // Stand in for the platform's `credentials.send`: the extension names a path; the platform adds the bound shop's host and the
  // token header. The record of what the extension asked for is `sends`.
  (client as unknown as { credentials: unknown }).credentials = {
    async send(role: string, req: { method: string; path: string; headers?: Record<string, string>; body?: string }) {
      sends.push({ role, ...req });
      const res = await marked(`https://${TEST_SHOP_HOST}${req.path}`, {
        method: req.method,
        headers: { ...(req.headers ?? {}), "X-Shopify-Access-Token": "shpat_test_token" },
        ...(req.body !== undefined ? { body: req.body } : {}),
      });
      return { status: res.status, headers: {}, body: new Uint8Array(await res.arrayBuffer()) };
    },
  };
  return client;
};

// ---------------------------------------------------------------------------
// Test constants
// ---------------------------------------------------------------------------

const TEST_CTX = {
  pluginToken: "tok_test_shopify",
  baseUrl: "https://api.k9o.test/v2",
  projectId: "proj_test_shopify",
  projectSlug: "test-shopify",
  extensionSlug: "k9o-shopify",
} as const;

const TEST_SHOP = "test-store";
const TEST_SHOP_HOST = `${TEST_SHOP}.myshopify.com`;

// ---------------------------------------------------------------------------
// Mock fetch factory
// ---------------------------------------------------------------------------

function makeShopifyFetch(): {
  fetchFn: typeof globalThis.fetch;
  calls: { url: string; body: unknown; headers: Record<string, string> }[];
} {
  const calls: { url: string; body: unknown; headers: Record<string, string> }[] = [];

  const fetchFn = async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : String(input);
    let body: unknown;
    if (init?.body) {
      const raw = String(init.body);
      try { body = JSON.parse(raw); } catch { body = raw; }
    }
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ url, body, headers });
    return new Response(JSON.stringify({}), { status: 200 });
  };

  return { fetchFn: fetchFn as typeof globalThis.fetch, calls };
}



// ---------------------------------------------------------------------------
// 1. Manifest
// ---------------------------------------------------------------------------

describe("k9o-shopify manifest", () => {
  test("slug is 'shopify'", () => {
    expect(manifest.slug).toBe("shopify");
  });

  test("attribution.built_by is 'kilimanjaro'", () => {
    expect(manifest.attribution?.built_by).toBe("kilimanjaro");
    expect(manifest.attribution?.trailblazer).toBeUndefined();
  });

  test("declares schema with 7 owned tables", () => {
    expect(manifest.schema?.tables).toHaveLength(7);
    expect(manifest.schema?.tables).toContain("shopify_privacy_requests");
    expect(manifest.schema?.tables).toContain("shopify_events");
    expect(manifest.schema?.tables).toContain("shopify_orders");
    expect(manifest.schema?.tables).toContain("shopify_products");
    expect(manifest.schema?.tables).toContain("shopify_customers");
    expect(manifest.schema?.tables).toContain("shopify_inventory");
    expect(manifest.schema?.tables).toContain("shopify_sync_state");
  });

  test("declares one webhook_ingress path on the gateway's shopify scheme, hooks none, the secret never named", () => {
    const m = manifest as typeof manifest & { webhook_ingress?: readonly Record<string, unknown>[]; hooks?: unknown };
    expect(m.webhook_ingress).toEqual([
      { path: "/shopify", signature_scheme: "shopify", signature_header: "X-Shopify-Hmac-Sha256", signing_secret_ref: "kibo://webhook-secrets/shopify", enabled: true },
    ]);
    expect(m.hooks).toBeUndefined();
    expect(JSON.stringify(m.webhook_ingress)).not.toMatch(/secret"?:\s*"[^k]/);
  });

  test("declares no feature flags: none is read under src/ or function/", () => {
    expect("feature_flags" in manifest).toBe(false);
    expect("featureFlags" in manifest).toBe(false);
  });

  test("🔴 declares no webhooks grant and the one write grant, tables write on _self", () => {
    expect(manifest.permissions.some((p) => p.domain === "webhooks")).toBe(false);
    expect(manifest.permissions.filter((p) => p.domain === "tables").map((p) => `${p.action}:${String(p.qualifier)}`).sort()).toEqual([
      "read:_self",
      "schema:_self",
      "write:_self",
    ]);
  });

  test("the manifest has no pricing block", () => {
    expect("pricing" in manifest).toBe(false);
  });

  test("surfaces.console serves one iframe page; tier unchanged and no runtime prefix", () => {
    expect(manifest.surfaces?.console?.iframe_path).toBe("iframe/console/index.html");
    expect(manifest.surfaces?.console?.routes).toEqual(["/extensions-admin/shopify/shops/:shop_domain/state"]);
    expect(manifest.surfaces?.background_logic?.runtime_tier).toBe("wasm");
    expect(JSON.stringify(manifest.surfaces?.runtime_api)).not.toContain('"prefix"');
  });
});




// ---------------------------------------------------------------------------
// 6. normaliseWebhook
// ---------------------------------------------------------------------------

describe("k9o-shopify normaliseWebhook", () => {
  test("orders/create event → eventType + orderId populated from body.id", () => {
    const ev = normaliseWebhook(
      "orders/create",
      "webhook-uuid-001",
      "test-store.myshopify.com",
      { id: 9876543, financial_status: "pending", email: "buyer@example.com" },
    );
    expect(ev.eventType).toBe("orders/create");
    expect(ev.webhookId).toBe("webhook-uuid-001");
    expect(ev.shopDomain).toBe("test-store.myshopify.com");
    expect(ev.orderId).toBe(9876543);
    expect(ev.productId).toBe(0);
    expect(ev.customerId).toBe(0);
  });

  test("products/update event → productId populated, orderId and customerId are 0", () => {
    const ev = normaliseWebhook(
      "products/update",
      "webhook-uuid-002",
      "test-store.myshopify.com",
      { id: 111222, title: "Hiking Boots", status: "active" },
    );
    expect(ev.eventType).toBe("products/update");
    expect(ev.productId).toBe(111222);
    expect(ev.orderId).toBe(0);
    expect(ev.customerId).toBe(0);
  });

  test("customers/create event → customerId populated", () => {
    const ev = normaliseWebhook(
      "customers/create",
      "webhook-uuid-003",
      "test-store.myshopify.com",
      { id: 555666, email: "new@example.com", first_name: "Jane" },
    );
    expect(ev.eventType).toBe("customers/create");
    expect(ev.customerId).toBe(555666);
    expect(ev.orderId).toBe(0);
    expect(ev.productId).toBe(0);
  });

  test("app/uninstalled event → correct eventType, all entity IDs are 0", () => {
    const ev = normaliseWebhook(
      "app/uninstalled",
      "webhook-uuid-004",
      "test-store.myshopify.com",
      {},
    );
    expect(ev.eventType).toBe("app/uninstalled");
    expect(ev.orderId).toBe(0);
    expect(ev.productId).toBe(0);
    expect(ev.customerId).toBe(0);
  });

  test("unknown topic header → eventType 'unknown'", () => {
    const ev = normaliseWebhook(
      "collections/create",
      "webhook-uuid-005",
      "test-store.myshopify.com",
      { id: 1 },
    );
    expect(ev.eventType).toBe("unknown");
  });
});

// ---------------------------------------------------------------------------
// 7. Entity extractors
// ---------------------------------------------------------------------------

describe("k9o-shopify entity extractors", () => {
  const baseOrderEvent: NormalisedEvent = {
    eventType: "orders/paid",
    webhookId: "wh-order-001",
    shopDomain: "test-store.myshopify.com",
    orderId: 9876543,
    productId: 0,
    customerId: 0,
    customerEmail: null,
    inventoryItemId: 0,
    refundId: 0,
    payload: {
      id: 9876543,
      name: "#1001",
      email: "buyer@example.com",
      financial_status: "paid",
      fulfillment_status: "fulfilled",
      total_price: "149.99",
      currency: "USD",
      created_at: "2026-05-16T08:00:00Z",
      updated_at: "2026-05-16T10:00:00Z",
    },
    receivedAtMs: 1747382400000,
  };

  const baseProductEvent: NormalisedEvent = {
    eventType: "products/update",
    webhookId: "wh-product-001",
    shopDomain: "test-store.myshopify.com",
    orderId: 0,
    productId: 111222,
    customerId: 0,
    customerEmail: null,
    inventoryItemId: 0,
    refundId: 0,
    payload: {
      id: 111222,
      title: "Hiking Boots",
      vendor: "Summit Gear",
      product_type: "Footwear",
      status: "active",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-05-16T10:00:00Z",
    },
    receivedAtMs: 1747382400000,
  };

  test("extractOrderRow returns populated OrderRow for orders/* event", () => {
    const row = extractOrderRow(baseOrderEvent);
    expect(row).not.toBeNull();
    expect(row?.shop).toBe("test-store.myshopify.com");
    expect(row?.orderId).toBe(9876543);
    expect(row?.name).toBe("#1001");
    expect(row?.customerId).toBe(0);
    expect(row?.email).toBe("buyer@example.com");
    expect(row?.financialStatus).toBe("paid");
    expect(row?.fulfillmentStatus).toBe("fulfilled");
    expect(row?.totalPrice).toBe("149.99");
    expect(row?.currency).toBe("USD");
    expect(row?.createdAtSeconds).toBeGreaterThan(0);
    expect(row?.updatedAtSeconds).toBeGreaterThan(0);
  });

  test("extractOrderRow returns null for a product event", () => {
    expect(extractOrderRow(baseProductEvent)).toBeNull();
  });

  test("extractProductRow returns populated ProductRow for products/* event", () => {
    const row = extractProductRow(baseProductEvent);
    expect(row).not.toBeNull();
    expect(row?.shop).toBe("test-store.myshopify.com");
    expect(row?.productId).toBe(111222);
    expect(row?.title).toBe("Hiking Boots");
    expect(row?.vendor).toBe("Summit Gear");
    expect(row?.productType).toBe("Footwear");
    expect(row?.status).toBe("active");
    expect(row?.createdAtSeconds).toBeGreaterThan(0);
    expect(row?.updatedAtSeconds).toBeGreaterThan(0);
  });

  test("extractProductRow returns null for an order event", () => {
    expect(extractProductRow(baseOrderEvent)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 8. processEvent
// ---------------------------------------------------------------------------

describe("k9o-shopify processEvent", () => {
  test("order event → orderRow populated + productRow null", () => {
    const ev: NormalisedEvent = {
      eventType: "orders/create",
      webhookId: "wh-pe-001",
      shopDomain: "test-store.myshopify.com",
      orderId: 100001,
      productId: 0,
      customerId: 0,
      customerEmail: null,
      inventoryItemId: 0,
      refundId: 0,
      payload: {
        id: 100001,
        name: "#1002",
        email: "buyer2@example.com",
        financial_status: "pending",
        fulfillment_status: "",
        total_price: "59.00",
        currency: "USD",
        created_at: "2026-05-16T12:00:00Z",
        updated_at: "2026-05-16T12:00:00Z",
      },
      receivedAtMs: 1747382400000,
    };
    const out = processEvent(ev);
    expect(out.rawRow).toBe(ev);
    expect(out.orderRow).not.toBeNull();
    expect(out.productRow).toBeNull();
  });

  test("product event → productRow populated + orderRow null", () => {
    const ev: NormalisedEvent = {
      eventType: "products/create",
      webhookId: "wh-pe-002",
      shopDomain: "test-store.myshopify.com",
      orderId: 0,
      productId: 333444,
      customerId: 0,
      customerEmail: null,
      inventoryItemId: 0,
      refundId: 0,
      payload: {
        id: 333444,
        title: "Trail Pack",
        vendor: "K9O Gear",
        product_type: "Bags",
        status: "active",
        created_at: "2026-05-16T12:00:00Z",
        updated_at: "2026-05-16T12:00:00Z",
      },
      receivedAtMs: 1747382400000,
    };
    const out = processEvent(ev);
    expect(out.rawRow).toBe(ev);
    expect(out.productRow).not.toBeNull();
    expect(out.orderRow).toBeNull();
  });
});



// ---------------------------------------------------------------------------
// 10. Inventory + refund + customer extractors
// ---------------------------------------------------------------------------

describe("k9o-shopify extractors", () => {
  test("extractInventoryRow populates per-variant inventory row", () => {
    const ev: NormalisedEvent = {
      eventType: "inventory_levels/update",
      webhookId: "wh-inv-001",
      shopDomain: "test-store.myshopify.com",
      orderId: 0,
      productId: 0,
      customerId: 0,
      customerEmail: null,
      inventoryItemId: 77001,
      refundId: 0,
      payload: {
        inventory_item_id: 77001,
        location_id: 88001,
        variant_id: 99001,
        available: 42,
      },
      receivedAtMs: 1747382400000,
    };
    const row = extractInventoryRow(ev);
    expect(row).not.toBeNull();
    expect(row?.inventoryItemId).toBe(77001);
    expect(row?.locationId).toBe(88001);
    expect(row?.variantId).toBe(99001);
    expect(row?.available).toBe(42);
    expect(row?.lastEventId).toBe("wh-inv-001");
  });

  test("extractInventoryRow returns null for non-inventory event", () => {
    const ev: NormalisedEvent = {
      eventType: "orders/paid",
      webhookId: "x",
      shopDomain: "s",
      orderId: 1,
      productId: 0,
      customerId: 0,
      customerEmail: null,
      inventoryItemId: 0,
      refundId: 0,
      payload: {},
      receivedAtMs: 0,
    };
    expect(extractInventoryRow(ev)).toBeNull();
  });

  test("extractRefundRow populates refund row + links to orderId from body", () => {
    const ev: NormalisedEvent = {
      eventType: "refunds/create",
      webhookId: "wh-refund-001",
      shopDomain: "test-store.myshopify.com",
      orderId: 555000,
      productId: 0,
      customerId: 0,
      customerEmail: null,
      inventoryItemId: 0,
      refundId: 12345,
      payload: {
        id: 12345,
        order_id: 555000,
        note: "Customer request",
        created_at: "2026-05-20T08:00:00Z",
        transactions: [{ amount: "29.99", currency: "USD", kind: "refund" }],
      },
      receivedAtMs: 1747382400000,
    };
    const row = extractRefundRow(ev);
    expect(row).not.toBeNull();
    expect(row?.refundId).toBe(12345);
    expect(row?.orderId).toBe(555000);
    expect(row?.note).toBe("Customer request");
    expect(row?.totalRefunded).toBe("29.99");
    expect(row?.currency).toBe("USD");
  });

  test("extractCustomerRow populates customer row for customers/* event", () => {
    const ev: NormalisedEvent = {
      eventType: "customers/create",
      webhookId: "wh-cust-001",
      shopDomain: "test-store.myshopify.com",
      orderId: 0,
      productId: 0,
      customerId: 444555,
      customerEmail: null,
      inventoryItemId: 0,
      refundId: 0,
      payload: {
        id: 444555,
        email: "new@example.com",
        first_name: "Jane",
        last_name: "Doe",
        orders_count: 0,
        state: "enabled",
      },
      receivedAtMs: 1747382400000,
    };
    const row = extractCustomerRow(ev);
    expect(row).not.toBeNull();
    expect(row?.customerId).toBe(444555);
    expect(row?.email).toBe("new@example.com");
    expect(row).not.toHaveProperty("firstName");
    expect(row).not.toHaveProperty("lastName");
    expect(row?.state).toBe("enabled");
  });

  test("normaliseWebhook extracts inventory_item_id from body for inventory_levels/update", () => {
    const ev = normaliseWebhook(
      "inventory_levels/update",
      "wh-inv-002",
      "test-store.myshopify.com",
      { inventory_item_id: 12321, location_id: 1, available: 7 },
    );
    expect(ev.eventType).toBe("inventory_levels/update");
    expect(ev.inventoryItemId).toBe(12321);
    expect(ev.orderId).toBe(0);
  });

  test("normaliseWebhook extracts refundId from body.id and orderId from body.order_id for refunds/create", () => {
    const ev = normaliseWebhook(
      "refunds/create",
      "wh-refund-002",
      "test-store.myshopify.com",
      { id: 999, order_id: 5000 },
    );
    expect(ev.eventType).toBe("refunds/create");
    expect(ev.refundId).toBe(999);
    expect(ev.orderId).toBe(5000);
  });
});


// ---------------------------------------------------------------------------
// 12. SHOPIFY_* error code enum + ShopifyError
// ---------------------------------------------------------------------------

describe("k9o-shopify error codes", () => {
  test("SHOPIFY_ERROR_META covers all 5 codes with correct HTTP statuses", () => {
    expect(SHOPIFY_ERROR_META.SHOPIFY_API_RATE_LIMITED.httpStatus).toBe(503);
    expect(SHOPIFY_ERROR_META.SHOPIFY_ORDER_NOT_FOUND.httpStatus).toBe(404);
    expect(SHOPIFY_ERROR_META.SHOPIFY_APP_UNINSTALLED.httpStatus).toBe(410);
    expect(SHOPIFY_ERROR_META.SHOPIFY_INVENTORY_INSUFFICIENT.httpStatus).toBe(422);
    expect(SHOPIFY_ERROR_META.SHOPIFY_REFUND_REJECTED.httpStatus).toBe(422);
  });

  test("ShopifyError carries code + httpStatus from meta", () => {
    const err = new ShopifyError("SHOPIFY_REFUND_REJECTED", "refund exceeds order amount");
    expect(err.code).toBe("SHOPIFY_REFUND_REJECTED");
    expect(err.httpStatus).toBe(422);
    expect(err.message).toBe("refund exceeds order amount");
    expect(err.name).toBe("ShopifyError");
  });

  test("ShopifyError defaults message to meta.trigger when omitted", () => {
    const err = new ShopifyError("SHOPIFY_APP_UNINSTALLED");
    expect(err.message).toContain("Shop owner uninstalled");
  });
});

// ---------------------------------------------------------------------------
// 13. Audit event derivation
// ---------------------------------------------------------------------------

describe("k9o-shopify audit event derivation", () => {
  test("deriveOrderAuditEvent maps orders/paid → extension.shopify.order.paid", () => {
    expect(deriveOrderAuditEvent("orders/paid")).toBe("extension.shopify.order.paid");
  });

  test("deriveOrderAuditEvent maps orders/fulfilled → extension.shopify.order.fulfilled", () => {
    expect(deriveOrderAuditEvent("orders/fulfilled")).toBe("extension.shopify.order.fulfilled");
  });

  test("deriveOrderAuditEvent maps orders/cancelled → extension.shopify.order.cancelled", () => {
    expect(deriveOrderAuditEvent("orders/cancelled")).toBe("extension.shopify.order.cancelled");
  });

  test("deriveOrderAuditEvent returns null for orders/create (non-high-value)", () => {
    expect(deriveOrderAuditEvent("orders/create")).toBeNull();
  });

  test("deriveOrderAuditEvent returns null for non-order topics", () => {
    expect(deriveOrderAuditEvent("products/update")).toBeNull();
    expect(deriveOrderAuditEvent("inventory_levels/update")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 14. Refund → shopify_orders.financial_status back-update
// ---------------------------------------------------------------------------

describe("k9o-shopify refund → order back-update derivation", () => {
  function refundEvent(opts: {
    orderId: number;
    refundAmount: string;
    orderTotal: string;
  }): NormalisedEvent {
    return {
      eventType: "refunds/create",
      webhookId: "wh-bu-001",
      shopDomain: "test-store.myshopify.com",
      orderId: opts.orderId,
      productId: 0,
      customerId: 0,
      customerEmail: null,
      inventoryItemId: 0,
      refundId: 9001,
      payload: {
        id: 9001,
        order_id: opts.orderId,
        order_total_price: opts.orderTotal,
        transactions: [{ amount: opts.refundAmount, currency: "USD", kind: "refund" }],
      },
      receivedAtMs: 0,
    };
  }

  test("whole-amount refund → financialStatusOverride 'refunded'", () => {
    const out = processEvent(refundEvent({ orderId: 12345, refundAmount: "149.99", orderTotal: "149.99" }));
    expect(out.derivedOrderUpdate).not.toBeNull();
    expect(out.derivedOrderUpdate?.financialStatusOverride).toBe("refunded");
    expect(out.derivedOrderUpdate?.orderId).toBe(12345);
    expect(out.derivedOrderUpdate?.shop).toBe("test-store.myshopify.com");
  });

  test("partial-amount refund → financialStatusOverride 'partially_refunded'", () => {
    const out = processEvent(refundEvent({ orderId: 12345, refundAmount: "50.00", orderTotal: "149.99" }));
    expect(out.derivedOrderUpdate?.financialStatusOverride).toBe("partially_refunded");
  });

  test("over-refund (sum > order total) → 'refunded' (treated as whole)", () => {
    const out = processEvent(refundEvent({ orderId: 12345, refundAmount: "200.00", orderTotal: "149.99" }));
    expect(out.derivedOrderUpdate?.financialStatusOverride).toBe("refunded");
  });

  test("detached refund (orderId 0) → derivedOrderUpdate null (defensive guard)", () => {
    const out = processEvent(refundEvent({ orderId: 0, refundAmount: "50.00", orderTotal: "149.99" }));
    expect(out.derivedOrderUpdate).toBeNull();
  });

  test("non-refund event (orders/paid) → derivedOrderUpdate null", () => {
    const ev: NormalisedEvent = {
      eventType: "orders/paid",
      webhookId: "x",
      shopDomain: "s",
      orderId: 1,
      productId: 0,
      customerId: 0,
      customerEmail: null,
      inventoryItemId: 0,
      refundId: 0,
      payload: { id: 1 },
      receivedAtMs: 0,
    };
    expect(processEvent(ev).derivedOrderUpdate).toBeNull();
  });

  test("sums multi-transaction refund payloads", () => {
    const ev: NormalisedEvent = {
      eventType: "refunds/create",
      webhookId: "wh-multi",
      shopDomain: "test-store.myshopify.com",
      orderId: 555,
      productId: 0,
      customerId: 0,
      customerEmail: null,
      inventoryItemId: 0,
      refundId: 9999,
      payload: {
        order_id: 555,
        order_total_price: "100.00",
        transactions: [
          { amount: "60.00", currency: "USD" },
          { amount: "40.00", currency: "USD" },
        ],
      },
      receivedAtMs: 0,
    };
    expect(processEvent(ev).derivedOrderUpdate?.financialStatusOverride).toBe("refunded");
  });
});

// ---------------------------------------------------------------------------
// 15. MC threshold gating helpers
// ---------------------------------------------------------------------------

describe("k9o-shopify MC threshold gating", () => {
  const baseThresholds: McThresholds = {
    refundAmountDollars: 50,
    inventoryAdjustmentsPerHour: 10,
  };

  test("shouldGateRefund: amount ≥ threshold → true", () => {
    expect(shouldGateRefund("50.00", baseThresholds)).toBe(true);
    expect(shouldGateRefund("100.00", baseThresholds)).toBe(true);
  });

  test("shouldGateRefund: amount < threshold → false", () => {
    expect(shouldGateRefund("49.99", baseThresholds)).toBe(false);
    expect(shouldGateRefund("0.01", baseThresholds)).toBe(false);
  });

  test("shouldGateRefund: threshold = 0 → always gate", () => {
    const t: McThresholds = { ...baseThresholds, refundAmountDollars: 0 };
    expect(shouldGateRefund("0.01", t)).toBe(true);
    expect(shouldGateRefund("9999.99", t)).toBe(true);
  });

  test("shouldGateRefund: threshold = -1 → never gate", () => {
    const t: McThresholds = { ...baseThresholds, refundAmountDollars: -1 };
    expect(shouldGateRefund("9999.99", t)).toBe(false);
    expect(shouldGateRefund("0.01", t)).toBe(false);
  });

  test("shouldGateInventory: recent count ≥ threshold → true", () => {
    expect(shouldGateInventory(10, baseThresholds)).toBe(true);
    expect(shouldGateInventory(50, baseThresholds)).toBe(true);
  });

  test("shouldGateInventory: recent count < threshold → false", () => {
    expect(shouldGateInventory(9, baseThresholds)).toBe(false);
    expect(shouldGateInventory(0, baseThresholds)).toBe(false);
  });

  test("shouldGateInventory: threshold = -1 → never gate", () => {
    const t: McThresholds = { ...baseThresholds, inventoryAdjustmentsPerHour: -1 };
    expect(shouldGateInventory(9999, t)).toBe(false);
  });
});


// ---------------------------------------------------------------------------
// 17. Backfill sync audit emission
// ---------------------------------------------------------------------------

describe("k9o-shopify backfill audit emission", () => {
  test("successful backfill emits sync.backfill_started + sync.backfill_completed", async () => {
    const calls: { url: string; body: unknown }[] = [];
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : String(input);
      let body: unknown;
      if (init?.body) {
        try { body = JSON.parse(String(init.body)); } catch { body = String(init.body); }
      }
      calls.push({ url, body });
      if (url.includes("/admin/api/")) {
        return new Response(JSON.stringify({ orders: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }) as typeof globalThis.fetch;

    const client = createExtensionClient({ context: TEST_CTX, fetchFn });
    const result = await backfillEntity(
      {
        ctx: { shopDomain: "test-store.myshopify.com" },
        entity: "orders",
        maxRecords: 1000,
      },
      client,
    );
    expect(result.exhausted).toBe(true);
    expect(result.fetched).toBe(0);

    const types = calls
      .filter((c) => c.url.includes("/audit/events"))
      .map((c) => (c.body as { eventType: string }).eventType);
    expect(types).toContain("extension.shopify.sync.backfill_started");
    expect(types).toContain("extension.shopify.sync.backfill_completed");
  });

  test("self-audit GAP-A: outbound.orders.create example shape", async () => {
    const calls: { url: string; body: unknown }[] = [];
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : String(input);
      let body: unknown;
      if (init?.body) {
        try { body = JSON.parse(String(init.body)); } catch { body = String(init.body); }
      }
      calls.push({ url, body });
      if (url.includes("/orders.json")) {
        return new Response(JSON.stringify({ order: { id: 999, name: "#1099" } }), { status: 201 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }) as typeof globalThis.fetch;

    const client = createExtensionClient({ context: TEST_CTX, fetchFn });
    const req: OrderCreateRequest = {
      shopDomain: "test-store.myshopify.com",
      lineItems: [{ variantId: "variant_xyz", quantity: 2, price: "24.99" }],
      customer: { email: "jane@example.com" },
    };
    const result = await outbound.orders.create(req, { shopDomain: req.shopDomain }, client);
    expect(result.ok).toBe(true);
    const adminCall = calls.find((c) => c.url.includes("/orders.json"));
    const proxiedBody = adminCall?.body as { order: { line_items: { variant_id: string; quantity: number }[]; customer: { email: string } } };
    expect(proxiedBody!.order.line_items[0]!.variant_id).toBe("variant_xyz");
    expect(proxiedBody!.order.line_items[0]!.quantity).toBe(2);
    expect(proxiedBody!.order.customer.email).toBe("jane@example.com");
  });

  test("self-audit GAP-B: sync.state reads shopify_sync_state row via k9o.tables.query", async () => {
    const calls: { url: string; body: unknown }[] = [];
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : String(input);
      let body: unknown;
      if (init?.body) {
        try { body = JSON.parse(String(init.body)); } catch { body = String(init.body); }
      }
      calls.push({ url, body });
      if (url.includes("/tables/shopify_sync_state/query")) {
        return new Response(
          JSON.stringify({
            data: {
              rows: [
                {
                  shop: "test-store.myshopify.com",
                  scope: "read_orders,write_orders",
                  last_webhook_id: "wh-last-001",
                  last_event_received: "2026-05-21T08:00:00Z",
                  installed_at: "2026-05-20T10:00:00Z",
                  install_status: "active",
                },
              ],
            },
            meta: { cursor: null, subscription: null, idempotency: null, warnings: null },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }) as typeof globalThis.fetch;

    const client = createExtensionClient({ context: TEST_CTX, fetchFn });
    const state = await sync.state({ shopDomain: "test-store.myshopify.com" }, client);
    expect(state).not.toBeNull();
    expect(state?.shop).toBe("test-store.myshopify.com");
    expect(state?.lastWebhookId).toBe("wh-last-001");
    expect(state?.installStatus).toBe("active");
  });

  test("self-audit GAP-B: sync.state returns null when no row exists", async () => {
    const fetchFn = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : String(input);
      if (url.includes("/tables/shopify_sync_state/query")) {
        return new Response(
          JSON.stringify({
            data: { rows: [] },
            meta: { cursor: null, subscription: null, idempotency: null, warnings: null },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }) as typeof globalThis.fetch;

    const client = createExtensionClient({ context: TEST_CTX, fetchFn });
    const state = await sync.state({ shopDomain: "missing-store.myshopify.com" }, client);
    expect(state).toBeNull();
  });

  test("401 backfill emits sync.backfill_failed and throws SHOPIFY_APP_UNINSTALLED", async () => {
    const calls: { url: string; body: unknown }[] = [];
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : String(input);
      let body: unknown;
      if (init?.body) {
        try { body = JSON.parse(String(init.body)); } catch { body = String(init.body); }
      }
      calls.push({ url, body });
      if (url.includes("/admin/api/")) {
        return new Response("unauthorized", { status: 401 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }) as typeof globalThis.fetch;

    const client = createExtensionClient({ context: TEST_CTX, fetchFn });
    let thrown: unknown;
    try {
      await backfillEntity(
        {
          ctx: { shopDomain: "test-store.myshopify.com" },
          entity: "orders",
          maxRecords: 100,
        },
        client,
      );
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeDefined();
    const code = (thrown as { code?: string }).code;
    const msg = (thrown as Error).message ?? "";
    expect(code === "SHOPIFY_APP_UNINSTALLED" || msg.includes("SHOPIFY_APP_UNINSTALLED") || msg.includes("backfill orders 401")).toBe(true);

    const types = calls
      .filter((c) => c.url.includes("/audit/events"))
      .map((c) => (c.body as { eventType: string }).eventType);
    expect(types).toContain("extension.shopify.sync.backfill_started");
    expect(types).toContain("extension.shopify.sync.backfill_failed");
  });
});
