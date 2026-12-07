/**
 * k9o-shopify: verified webhook deliveries persisted into the extension's tables.
 *
 * Every ingestDelivery() call is a fresh invocation: the only thing shared between calls is the in-memory stand-in for
 * the extension's tables, which applies the same semantics the gateway does (upsert with `update: []` leaves an
 * existing row alone; update and delete take a condition list).
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { manifest } from "../manifest.ts";
import { ingestDelivery, type IngestDelivery, type IngestTables } from "../src/ingest.ts";
import { migrationColumns, migrationUniqueKeys } from "./migration-columns.ts";

type Row = Record<string, unknown>;
type Cond = { field: string; op: "eq" | "neq" | "lt" | "in"; value: unknown };
type Write = { op: "upsert" | "update" | "delete"; table: string; values: Row[]; conflictTarget?: string[] };

const KEYS: Record<string, string[]> = {
  shopify_events: ["webhook_id"],
  shopify_orders: ["shop", "order_id"],
  shopify_products: ["shop", "product_id"],
  shopify_customers: ["shop", "customer_id"],
  shopify_inventory: ["shop", "inventory_item_id", "location_id"],
  shopify_sync_state: ["shop"],
  shopify_privacy_requests: ["request_id"],
};

function makeTables(opts: { failOnce?: (table: string, op: string) => boolean } = {}) {
  const data = new Map<string, Row[]>();
  const writes: Write[] = [];
  let failed = false;
  const rowsOf = (t: string): Row[] => {
    if (!data.has(t)) data.set(t, []);
    return data.get(t)!;
  };
  const test = (row: Row, c: Cond): boolean => {
    const v = row[c.field];
    if (c.op === "eq") return v === c.value;
    if (c.op === "neq") return v !== c.value;
    if (c.op === "lt") return typeof v === "number" && typeof c.value === "number" && v < c.value;
    return Array.isArray(c.value) && c.value.includes(v);
  };
  const matches = (row: Row, f: Cond[] | Row): boolean =>
    Array.isArray(f) ? f.every((c) => test(row, c)) : Object.entries(f).every(([k, v]) => row[k] === v);
  const maybeFail = (table: string, op: string) => {
    if (!failed && opts.failOnce?.(table, op)) {
      failed = true;
      throw new Error("injected failure");
    }
  };
  const tables: IngestTables = {
    async query(table, filter, o = {}) {
      const rows = rowsOf(table).filter((r) => matches(r, filter)).slice(0, o.limit ?? 1000);
      return { rows: rows.map((r) => (o.select ? Object.fromEntries(o.select.map((c) => [c, r[c]])) : { ...r })) };
    },
    async upsert(table, values, o) {
      maybeFail(table, "upsert");
      const list = Array.isArray(values) ? values : [values];
      writes.push({ op: "upsert", table, values: list.map((v) => ({ ...v })), conflictTarget: o.conflictTarget });
      let n = 0;
      for (const v of list) {
        const hit = rowsOf(table).find((r) => o.conflictTarget.every((k) => r[k] === v[k]));
        if (!hit) {
          rowsOf(table).push({ ...v });
          n++;
          continue;
        }
        const cols = o.update ?? Object.keys(v).filter((k) => !o.conflictTarget.includes(k));
        for (const k of cols) hit[k] = v[k];
        if (cols.length > 0) n++;
      }
      return { rowCount: n };
    },
    async update(table, set, filter) {
      writes.push({ op: "update", table, values: [{ ...set }] });
      let n = 0;
      for (const r of rowsOf(table)) if (matches(r, filter)) { Object.assign(r, set); n++; }
      return { rowCount: n };
    },
    async delete(table, filter) {
      writes.push({ op: "delete", table, values: [] });
      const keep = rowsOf(table).filter((r) => !matches(r, filter));
      const n = rowsOf(table).length - keep.length;
      data.set(table, keep);
      return { rowCount: n };
    },
  };
  return { tables, rowsOf, writes, data };
}

const SHOP = "acme-store.myshopify.com";
const OTHER = "other-shop.myshopify.com";

let counter = 0;
function delivery(topic: string, body: Row, o: { shop?: string; id?: string; at?: string } = {}): IngestDelivery {
  counter += 1;
  return {
    deliveryId: o.id ?? `sha256:d${counter}`,
    body: JSON.stringify(body),
    json: body,
    receivedAt: o.at ?? "2026-11-08T10:00:00.000Z",
    headers: {
      "x-shopify-topic": topic,
      "x-shopify-shop-domain": o.shop ?? SHOP,
      "x-shopify-webhook-id": `unsigned-${counter}`,
      "content-type": "application/json",
    },
  };
}

const order = (id: number, updated: string, extra: Row = {}): Row => ({
  id,
  name: `#${id}`,
  email: "buyer@example.com",
  phone: "+15550100",
  customer: { id: 77, email: "buyer@example.com", first_name: "Jane", last_name: "Doe" },
  billing_address: { name: "Jane Doe", address1: "1 Main St" },
  financial_status: "pending",
  fulfillment_status: null,
  total_price: "40.00",
  currency: "USD",
  created_at: "2026-11-01T09:00:00Z",
  updated_at: updated,
  ...extra,
});

const T1 = "2026-11-08T09:00:00Z";
const T2 = "2026-11-08T09:05:00Z";

describe("a verified delivery is persisted", () => {
  test("an order is stored with ids, totals and statuses and nothing personal", async () => {
    const s = makeTables();
    const r = await ingestDelivery(delivery("orders/create", order(1001, T1)), s.tables);
    expect(r).toEqual({ status: "applied", topic: "orders/create" });
    const row = s.rowsOf("shopify_orders")[0]!;
    expect(row).toMatchObject({ shop: SHOP, order_id: 1001, name: "#1001", customer_id: 77, financial_status: "pending", total_price: "40.00", currency: "USD" });
    expect(row["updated_at_seconds"]).toBe(Date.parse(T1) / 1000);
    expect(s.rowsOf("shopify_events")[0]).toMatchObject({ event_type: "orders/create", shop_domain: SHOP });
    expect(s.rowsOf("shopify_sync_state")[0]).toMatchObject({ shop: SHOP, scope: "" });
  });

  test("no write carries a name, phone, address or the raw payload; the only personal columns are the email and the customer id", async () => {
    const s = makeTables();
    await ingestDelivery(delivery("orders/create", order(1001, T1)), s.tables);
    await ingestDelivery(delivery("customers/create", { id: 77, email: "buyer@example.com", first_name: "Jane", last_name: "Doe", orders_count: 1, state: "enabled", updated_at: T1 }), s.tables);
    const text = JSON.stringify(s.writes);
    for (const pii of ["Jane", "Doe", "+15550100", "1 Main St"]) expect(text).not.toContain(pii);
    for (const w of s.writes) for (const v of w.values) for (const k of ["payload", "phone", "first_name", "last_name", "address"]) expect(k in v).toBe(false);
  });

  test("an email is stored trimmed and lower-cased by every writer: orders, customers, privacy requests", async () => {
    const s = makeTables();
    await ingestDelivery(delivery("orders/create", order(1001, T1, { email: "  Buyer@Example.COM  " })), s.tables);
    await ingestDelivery(delivery("customers/create", { id: 77, email: "  Buyer@Example.COM  ", orders_count: 1, state: "enabled", updated_at: T1 }), s.tables);
    await ingestDelivery(delivery("customers/data_request", { shop_domain: SHOP, customer: { id: 77, email: "  Buyer@Example.COM " }, data_request: { id: 1 } }), s.tables);
    expect(s.rowsOf("shopify_orders")[0]!["email"]).toBe("buyer@example.com");
    expect(s.rowsOf("shopify_customers")[0]!["email"]).toBe("buyer@example.com");
    expect(s.rowsOf("shopify_privacy_requests")[0]!["email"]).toBe("buyer@example.com");
  });

  test("an order or customer without an email is stored with a null email, not an empty string", async () => {
    const s = makeTables();
    await ingestDelivery(delivery("orders/create", order(1001, T1, { email: "   ", customer: { id: 77 } })), s.tables);
    await ingestDelivery(delivery("customers/create", { id: 78, orders_count: 0, state: "disabled", updated_at: T1 }), s.tables);
    expect(s.rowsOf("shopify_orders")[0]!["email"]).toBeNull();
    expect(s.rowsOf("shopify_customers")[0]!["email"]).toBeNull();
  });

  test("a retried delivery is a no-op: same rows, no second ledger entry", async () => {
    const s = makeTables();
    const d = delivery("orders/create", order(1001, T1));
    await ingestDelivery(d, s.tables);
    const before = JSON.stringify([...s.data.entries()]);
    const again = await ingestDelivery(d, s.tables);
    expect(again.status).toBe("duplicate");
    expect(JSON.stringify([...s.data.entries()])).toBe(before);
  });

  test("a crash before the ledger row is written repeats safely", async () => {
    const s = makeTables({ failOnce: (table) => table === "shopify_events" });
    const d = delivery("orders/create", order(1001, T1));
    await expect(ingestDelivery(d, s.tables)).rejects.toThrow("injected failure");
    expect(s.rowsOf("shopify_orders")).toHaveLength(1);
    expect(s.rowsOf("shopify_events")).toHaveLength(0);
    expect((await ingestDelivery(d, s.tables)).status).toBe("applied");
    expect(s.rowsOf("shopify_orders")).toHaveLength(1);
    expect(s.rowsOf("shopify_events")).toHaveLength(1);
  });

  test("delivered out of order, the newest event wins either way round", async () => {
    for (const order_ of [[0, 1], [1, 0]] as const) {
      const s = makeTables();
      const events = [
        delivery("orders/updated", order(1001, T1, { financial_status: "pending" })),
        delivery("orders/paid", order(1001, T2, { financial_status: "paid" })),
      ];
      for (const i of order_) await ingestDelivery(events[i]!, s.tables);
      expect(s.rowsOf("shopify_orders")).toHaveLength(1);
      expect(s.rowsOf("shopify_orders")[0]!["financial_status"]).toBe("paid");
    }
  });

  test("products, customers and inventory levels are stored, newest wins, and a delete removes the row", async () => {
    const s = makeTables();
    await ingestDelivery(delivery("products/update", { id: 5, title: "Boots", vendor: "Acme", product_type: "shoes", status: "active", updated_at: T2 }), s.tables);
    await ingestDelivery(delivery("products/update", { id: 5, title: "Old boots", vendor: "Acme", product_type: "shoes", status: "draft", updated_at: T1 }), s.tables);
    expect(s.rowsOf("shopify_products")[0]).toMatchObject({ title: "Boots", status: "active" });
    await ingestDelivery(delivery("inventory_levels/update", { inventory_item_id: 9, location_id: 3, available: 4, updated_at: T2 }), s.tables);
    await ingestDelivery(delivery("inventory_levels/update", { inventory_item_id: 9, location_id: 3, available: 8, updated_at: T1 }), s.tables);
    expect(s.rowsOf("shopify_inventory")[0]).toMatchObject({ inventory_item_id: 9, location_id: 3, available: 4 });
    await ingestDelivery(delivery("customers/create", { id: 77, orders_count: 2, state: "enabled", updated_at: T1 }), s.tables);
    expect(s.rowsOf("shopify_customers")[0]).toMatchObject({ customer_id: 77, orders_count: 2, state: "enabled" });
    await ingestDelivery(delivery("products/delete", { id: 5 }), s.tables);
    await ingestDelivery(delivery("customers/delete", { id: 77 }), s.tables);
    expect(s.rowsOf("shopify_products")).toHaveLength(0);
    expect(s.rowsOf("shopify_customers")).toHaveLength(0);
  });

  test("a refund updates the parent order: whole refund -> refunded, partial -> partially_refunded, and a later orders/updated wins", async () => {
    const s = makeTables();
    await ingestDelivery(delivery("orders/paid", order(1001, T1, { financial_status: "paid" })), s.tables);
    await ingestDelivery(delivery("refunds/create", { id: 1, order_id: 1001, transactions: [{ amount: "10.00", currency: "USD" }], created_at: T2 }), s.tables);
    expect(s.rowsOf("shopify_orders")[0]!["financial_status"]).toBe("partially_refunded");
    await ingestDelivery(delivery("refunds/create", { id: 2, order_id: 1001, transactions: [{ amount: "40.00", currency: "USD" }], created_at: T2 }), s.tables);
    expect(s.rowsOf("shopify_orders")[0]!["financial_status"]).toBe("refunded");
    await ingestDelivery(delivery("refunds/create", { id: 3, order_id: 1001, transactions: [{ amount: "5.00" }], created_at: T2 }), s.tables);
    expect(s.rowsOf("shopify_orders")[0]!["financial_status"]).toBe("refunded");
    await ingestDelivery(delivery("orders/updated", order(1001, "2026-11-08T10:00:00Z", { financial_status: "partially_refunded" })), s.tables);
    expect(s.rowsOf("shopify_orders")[0]!["financial_status"]).toBe("partially_refunded");
  });

  test("a refund for an order not stored yet changes nothing and is still acknowledged", async () => {
    const s = makeTables();
    const r = await ingestDelivery(delivery("refunds/create", { id: 1, order_id: 4040, transactions: [{ amount: "1.00" }] }), s.tables);
    expect(r.status).toBe("applied");
    expect(s.rowsOf("shopify_orders")).toHaveLength(0);
  });

  test("progress is recorded on the sync-state row", async () => {
    const s = makeTables();
    const d = delivery("orders/create", order(1001, T1), { id: "sha256:progress", at: "2026-11-08T11:00:00.000Z" });
    await ingestDelivery(d, s.tables);
    expect(s.rowsOf("shopify_sync_state")[0]).toMatchObject({ last_webhook_id: "sha256:progress", last_event_received: "2026-11-08T11:00:00.000Z", scope: "" });
  });
});

describe("app/uninstalled", () => {
  test("revokes the shop; later work for it is refused and writes nothing", async () => {
    const s = makeTables();
    await ingestDelivery(delivery("orders/create", order(1001, T1)), s.tables);
    expect((await ingestDelivery(delivery("app/uninstalled", { id: 1, domain: SHOP }), s.tables)).status).toBe("applied");
    expect(s.rowsOf("shopify_sync_state")[0]!["install_status"]).toBe("revoked");
    const before = JSON.stringify([...s.data.entries()]);
    const r = await ingestDelivery(delivery("orders/updated", order(1001, T2, { financial_status: "paid" })), s.tables);
    expect(r.status).toBe("refused");
    expect(JSON.stringify([...s.data.entries()])).toBe(before);
  });

  test("another shop is unaffected", async () => {
    const s = makeTables();
    await ingestDelivery(delivery("app/uninstalled", { id: 1 }), s.tables);
    expect((await ingestDelivery(delivery("orders/create", order(2002, T1), { shop: OTHER }), s.tables)).status).toBe("applied");
  });
});

describe("privacy webhooks", () => {
  async function seeded() {
    const s = makeTables();
    await ingestDelivery(delivery("orders/create", order(1001, T1)), s.tables);
    await ingestDelivery(delivery("orders/create", order(1002, T1, { customer: { id: 88 } })), s.tables);
    await ingestDelivery(delivery("customers/create", { id: 77, orders_count: 1, state: "enabled", updated_at: T1 }), s.tables);
    await ingestDelivery(delivery("customers/create", { id: 88, orders_count: 1, state: "enabled", updated_at: T1 }), s.tables);
    await ingestDelivery(delivery("products/create", { id: 5, title: "Boots", updated_at: T1 }), s.tables);
    await ingestDelivery(delivery("inventory_levels/update", { inventory_item_id: 9, location_id: 3, available: 4, updated_at: T1 }), s.tables);
    await ingestDelivery(delivery("customers/data_request", { shop_domain: SHOP, customer: { id: 77 }, data_request: { id: 1234 } }), s.tables);
    await ingestDelivery(delivery("customers/data_request", { shop_domain: SHOP, customer: { id: 88 }, data_request: { id: 1235 } }), s.tables);
    await ingestDelivery(delivery("orders/create", order(3003, T1), { shop: OTHER }), s.tables);
    return s;
  }
  const everything = (s: ReturnType<typeof makeTables>, shop: string) =>
    Object.keys(KEYS).flatMap((t) => s.rowsOf(t).filter((r) => r["shop"] === shop || r["shop_domain"] === shop));

  test("customers/data_request is recorded for the operator and exports nothing", async () => {
    const s = makeTables();
    const d = delivery("customers/data_request", { shop_domain: SHOP, customer: { id: 77, email: "buyer@example.com" }, orders_requested: [1001], data_request: { id: 1234 } }, { id: "sha256:dr1" });
    expect((await ingestDelivery(d, s.tables)).status).toBe("recorded");
    expect((await ingestDelivery(d, s.tables)).status).toBe("recorded");
    expect(s.rowsOf("shopify_privacy_requests")).toEqual([
      { request_id: "sha256:dr1", shop: SHOP, kind: "customers/data_request", customer_id: 77, email: "buyer@example.com", shopify_request_id: 1234, received_at: "2026-11-08T10:00:00.000Z" },
    ]);
  });

  test("customers/redact leaves nothing of that customer and keeps everyone else's rows", async () => {
    const s = await seeded();
    const r = await ingestDelivery(delivery("customers/redact", { shop_domain: SHOP, customer: { id: 77 }, orders_to_redact: [1001] }), s.tables);
    expect(r.status).toBe("redacted");
    expect(s.rowsOf("shopify_customers").map((c) => c["customer_id"])).toEqual([88]);
    expect(s.rowsOf("shopify_orders").find((o) => o["order_id"] === 1001)!["customer_id"]).toBe(0);
    expect(s.rowsOf("shopify_orders").find((o) => o["order_id"] === 1002)!["customer_id"]).toBe(88);
    expect(s.rowsOf("shopify_privacy_requests").map((p) => p["customer_id"])).toEqual([88]);
    expect(everything(s, SHOP).filter((r) => r["customer_id"] === 77)).toEqual([]);
    expect(s.rowsOf("shopify_orders").find((o) => o["shop"] === OTHER)!["customer_id"]).toBe(77);
  });

  test("customers/redact clears the email too, matched by the email the request names, and keeps another buyer's", async () => {
    const s = await seeded();
    await ingestDelivery(delivery("orders/create", order(1004, T1, { email: "buyer@example.com", customer: { id: 0 } })), s.tables);
    await ingestDelivery(delivery("customers/redact", { shop_domain: SHOP, customer: { id: 77, email: " Buyer@Example.com " }, orders_to_redact: [] }), s.tables);
    expect(s.rowsOf("shopify_orders").find((o) => o["order_id"] === 1001)!["email"]).toBeNull();
    expect(s.rowsOf("shopify_orders").find((o) => o["order_id"] === 1004)!["email"]).toBeNull();
    expect(everything(s, SHOP).filter((r) => r["email"] === "buyer@example.com")).toEqual([]);
  });

  test("customers/redact also clears the customer id on orders that the request does not list", async () => {
    const s = await seeded();
    await ingestDelivery(delivery("customers/redact", { shop_domain: SHOP, customer: { id: 77 }, orders_to_redact: [] }), s.tables);
    expect(s.rowsOf("shopify_orders").find((o) => o["order_id"] === 1001)!["customer_id"]).toBe(0);
  });

  test("shop/redact deletes every row of the shop in every table, including its sync state, and no other shop's", async () => {
    const s = await seeded();
    const r = await ingestDelivery(delivery("shop/redact", { shop_domain: SHOP, shop_id: 1 }), s.tables);
    expect(r.status).toBe("redacted");
    expect(everything(s, SHOP)).toEqual([]);
    for (const t of Object.keys(KEYS)) expect(s.rowsOf(t).some((x) => x["shop"] === SHOP || x["shop_domain"] === SHOP), t).toBe(false);
    expect(everything(s, OTHER).length).toBeGreaterThan(0);
  });

  test("shop/redact works after the app was uninstalled, and a repeat changes nothing", async () => {
    const s = await seeded();
    await ingestDelivery(delivery("app/uninstalled", { id: 1 }), s.tables);
    const d = delivery("shop/redact", { shop_domain: SHOP });
    expect((await ingestDelivery(d, s.tables)).status).toBe("redacted");
    expect((await ingestDelivery(d, s.tables)).status).toBe("redacted");
    expect(everything(s, SHOP)).toEqual([]);
  });

  test("a privacy webhook whose header names a different shop than its signed body is refused and deletes nothing", async () => {
    const s = await seeded();
    const before = JSON.stringify([...s.data.entries()]);
    const r = await ingestDelivery(delivery("shop/redact", { shop_domain: SHOP }, { shop: OTHER }), s.tables);
    expect(r.status).toBe("rejected");
    expect(JSON.stringify([...s.data.entries()])).toBe(before);
  });

  test("a privacy webhook with no shop_domain in its body is rejected", async () => {
    const s = await seeded();
    expect((await ingestDelivery(delivery("shop/redact", { shop_id: 1 }), s.tables)).status).toBe("rejected");
  });
});

describe("what is refused without a retry", () => {
  test("a missing or non-myshopify shop domain, and a body that is not a JSON object", async () => {
    const s = makeTables();
    for (const shop of ["", "evil.example.com", "Bad_Name.myshopify.com", "a.b.myshopify.com"]) {
      expect((await ingestDelivery(delivery("orders/create", order(1, T1), { shop }), s.tables)).status, shop).toBe("rejected");
    }
    const bad = { ...delivery("orders/create", {}), body: "not json", json: undefined };
    expect((await ingestDelivery(bad, s.tables)).status).toBe("rejected");
    expect([...s.data.values()].every((rows) => rows.length === 0)).toBe(true);
  });

  test("an unknown topic is acknowledged into the ledger only", async () => {
    const s = makeTables();
    expect((await ingestDelivery(delivery("collections/create", { id: 1 }), s.tables)).status).toBe("applied");
    expect(s.rowsOf("shopify_events")[0]).toMatchObject({ event_type: "unknown" });
    expect(s.rowsOf("shopify_orders")).toHaveLength(0);
  });
});

describe("migrations and sources", () => {
  test("the sync-state scope defaults to the empty string and the personal columns are gone", () => {
    const sql = readdirSync(new URL("../migrations/", import.meta.url)).filter((n) => n.endsWith(".up.sql")).map((f) => readFileSync(new URL(`../migrations/${f}`, import.meta.url), "utf8")).join("\n");
    expect(sql).toMatch(/ALTER TABLE shopify_sync_state ALTER COLUMN scope SET DEFAULT ''/);
    const cols = migrationColumns();
    for (const t of ["shopify_orders", "shopify_customers", "shopify_privacy_requests"]) expect(cols.get(t)!.has("email"), t).toBe(true);
    expect(cols.get("shopify_orders")!.has("customer_id")).toBe(true);
    for (const c of ["first_name", "last_name"]) expect(cols.get("shopify_customers")!.has(c), c).toBe(false);
    expect(cols.get("shopify_events")!.has("payload")).toBe(false);
  });

  test("no migration creates a function, trigger, procedure, event trigger or extension (the platform refuses persisted code)", () => {
    for (const f of readdirSync(new URL("../migrations/", import.meta.url)).filter((n) => n.endsWith(".up.sql"))) {
      const sql = readFileSync(new URL(`../migrations/${f}`, import.meta.url), "utf8");
      expect(sql, f).not.toMatch(/\bCREATE\s+(OR\s+REPLACE\s+)?(FUNCTION|TRIGGER|PROCEDURE|EVENT\s+TRIGGER|EXTENSION)\b/i);
    }
  });

  test("every column the handler writes is a migration column and every conflict target is a key", async () => {
    const columns = migrationColumns();
    const uniques = migrationUniqueKeys();
    const s = await (async () => {
      const t = makeTables();
      const run = (topic: string, body: Row, o: Parameters<typeof delivery>[2] = {}) => ingestDelivery(delivery(topic, body, o), t.tables);
      await run("orders/create", order(1, T1));
      await run("refunds/create", { id: 1, order_id: 1, transactions: [{ amount: "1" }] });
      await run("products/create", { id: 5, title: "x", updated_at: T1 });
      await run("customers/create", { id: 7, orders_count: 1, updated_at: T1 });
      await run("inventory_levels/update", { inventory_item_id: 9, location_id: 3, available: 1, updated_at: T1 });
      await run("customers/data_request", { shop_domain: SHOP, customer: { id: 7 }, data_request: { id: 1 } });
      await run("customers/redact", { shop_domain: SHOP, customer: { id: 7 }, orders_to_redact: [1] });
      await run("app/uninstalled", { id: 1 });
      await run("shop/redact", { shop_domain: SHOP });
      return t;
    })();
    const tablesWritten = new Set(s.writes.map((w) => w.table));
    for (const t of Object.keys(KEYS)) expect(tablesWritten.has(t), t).toBe(true);
    for (const w of s.writes) {
      const known = columns.get(w.table);
      expect(known, `${w.table} is a migration table`).toBeDefined();
      for (const v of w.values) for (const k of Object.keys(v)) expect(known!.has(k), `${w.table}.${k}`).toBe(true);
      if (w.conflictTarget) {
        const ok = (uniques.get(w.table) ?? []).some((u) => u.length === w.conflictTarget!.length && u.every((c) => w.conflictTarget!.includes(c)));
        expect(ok, `${w.table} conflict target ${w.conflictTarget.join(",")}`).toBe(true);
      }
    }
  });

  test("every table the manifest declares has a migration, and the handler holds no secret and no module state", () => {
    for (const t of manifest.schema!.tables) expect(migrationColumns().has(t), t).toBe(true);
    for (const f of ["ingest.ts", "webhook.ts"]) {
      const src = readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8");
      expect(src, f).not.toMatch(/kibo\.|client_secret|clientSecret|crypto\.subtle|verifyShopifySignature|^let _/m);
    }
    const fn = readFileSync(new URL("../function/main.ts", import.meta.url), "utf8");
    expect(fn).toContain('webhookIngress.handle("/shopify"');
  });
});
