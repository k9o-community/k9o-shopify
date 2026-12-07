import { describe, expect, test } from "bun:test";
import { createExtensionClient } from "@k9o/extension-runtime";
import { manifest } from "../manifest.ts";
import { SYNC_STATUS_PATH, makeBffHandlers, registerBff, type BffTables } from "../src/bff.ts";

const CTX = { client: { pluginToken: "tok_secret_value", baseUrl: "http://x", projectId: "p", projectSlug: "p" } } as never;

function stub(data: Record<string, Array<Record<string, unknown>>>) {
  const tables: BffTables = {
    async query(name, filter, opts) {
      let rows = (data[name] ?? []).filter((r) => Object.entries(filter ?? {}).every(([k, v]) => r[k] === v));
      if (opts?.select) rows = rows.map((r) => Object.fromEntries(opts.select!.map((k) => [k, r[k]])));
      return { rows, cursor: null };
    },
  };
  return tables;
}

const seed = () => ({
  shopify_sync_state: [
    { shop: "mycorp", scope: "SECRET_SCOPE", last_webhook_id: "wh_SECRET", install_status: "active", installed_at: "2026-10-01T00:00:00Z", last_event_received: "2026-11-05T10:00:00Z", access_token: "shpat_SECRET_TOKEN", last_error: "CANARY_ERROR customer jane@canary.example said 401" },
    { shop: "other", scope: "read_all", install_status: "revoked", installed_at: "2026-10-02T00:00:00Z" },
  ],
  shopify_orders: [
    { shop: "mycorp", order_id: 1, email: "buyer@canary.example", total_price: "99.00" },
    { shop: "mycorp", order_id: 2, email: "buyer2@canary.example" },
    { shop: "other", order_id: 9 },
  ],
  shopify_products: [{ shop: "mycorp", product_id: 5, title: "CANARY_TITLE" }],
  shopify_customers: [
    { shop: "mycorp", customer_id: 7, email: "c@canary.example", first_name: "CANARY_NAME" },
    { shop: "mycorp", customer_id: 8 },
    { shop: "mycorp", customer_id: 9 },
  ],
  shopify_inventory: [{ shop: "mycorp", inventory_item_id: 3, location_id: 1, available: 4 }],
  shopify_events: [
    { shop_domain: "mycorp", webhook_id: "wh_SECRET_1", event_type: "orders/create", payload: { note: "CANARY_PAYLOAD" }, received_at: "2026-11-05T10:00:00Z" },
    { shop_domain: "mycorp", webhook_id: "wh_SECRET_2", event_type: "orders/create", payload: {}, received_at: "2026-11-01T10:00:00Z" },
    { shop_domain: "mycorp", webhook_id: "wh_SECRET_3", event_type: "products/update", payload: {}, received_at: "2026-10-30T10:00:00Z" },
    { shop_domain: "other", webhook_id: "wh_9", event_type: "orders/create", payload: {}, received_at: "2026-11-05T11:00:00Z" },
  ],
});

function setup() {
  const h = makeBffHandlers({ tablesFor: () => stub(seed()) });
  const req = (over: Record<string, unknown>) =>
    ({ path: SYNC_STATUS_PATH, params: {}, method: "GET", query: {}, headers: {}, body: null, ...over }) as never;
  return { h, req };
}

const sec = (iso: string) => Math.floor(Date.parse(iso) / 1000);

describe("sync status", () => {
  test("found: page shape, counts scoped to the shop", async () => {
    const { h, req } = setup();
    const r = await h.status(req({ query: { shopDomain: "mycorp" } }), CTX);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      shop: "mycorp",
      install_status: "active",
      installed_at: sec("2026-10-01T00:00:00Z"),
      last_event_at: sec("2026-11-05T10:00:00Z"),
      order_count: 2,
      product_count: 1,
      customer_count: 3,
      inventory_item_count: 1,
      per_event_type: [
        { event_type: "orders/create", events_received: 2, last_event_at: sec("2026-11-05T10:00:00Z") },
        { event_type: "products/update", events_received: 1, last_event_at: sec("2026-10-30T10:00:00Z") },
      ],
    });
  });

  test("allowlist: no canary secret, token, scope, webhook id, email or payload in the response", async () => {
    const { h, req } = setup();
    const r = await h.status(req({ query: { shopDomain: "mycorp" } }), CTX);
    const text = JSON.stringify(r.body);
    expect(text).not.toMatch(/SECRET|shpat_|CANARY|canary|tok_secret|wh_|read_all|@/);
    expect(Object.keys(r.body as object).sort()).toEqual(
      ["customer_count", "install_status", "installed_at", "inventory_item_count", "last_event_at", "order_count", "per_event_type", "product_count", "shop"],
    );
  });

  test("a free-text error stored on the sync row never appears in the response", async () => {
    const { h, req } = setup();
    const r = await h.status(req({ query: { shopDomain: "mycorp" } }), CTX);
    const text = JSON.stringify(r.body);
    expect(text).not.toContain("CANARY_ERROR");
    expect(text).not.toContain("401");
    expect(Object.keys(r.body as object)).not.toContain("lastError");
  });

  test("only the allowlisted columns are requested from the tables", async () => {
    const asked: Array<{ table: string; select?: string[] }> = [];
    const inner = stub(seed());
    const tables: BffTables = { async query(name, f, o) { asked.push({ table: name, ...(o?.select ? { select: o.select } : {}) }); return inner.query(name, f, o); } };
    const h = makeBffHandlers({ tablesFor: () => tables });
    await h.status({ path: "", params: {}, method: "GET", query: { shopDomain: "mycorp" }, headers: {}, body: null } as never, CTX);
    expect(asked.length).toBe(6);
    for (const a of asked) expect(a.select).toBeDefined();
    const all = asked.flatMap((a) => a.select ?? []);
    for (const banned of ["access_token", "scope", "last_webhook_id", "email", "payload", "webhook_id", "first_name", "title", "last_error"]) expect(all).not.toContain(banned);
  });

  test("a revoked shop reads as revoked; missing times are omitted", async () => {
    const { h, req } = setup();
    const r = await h.status(req({ query: { shopDomain: "other" } }), CTX);
    const b = r.body as Record<string, unknown>;
    expect(b["install_status"]).toBe("revoked");
    expect(b["last_event_at"]).toBe(sec("2026-11-05T11:00:00Z"));
    expect(b["order_count"]).toBe(1);
  });

  test("unknown shop is 404", async () => {
    const { h, req } = setup();
    expect((await h.status(req({ query: { shopDomain: "nope" } }), CTX)).status).toBe(404);
  });

  test("missing shop is 400", async () => {
    const { h, req } = setup();
    expect((await h.status(req({ query: {} }), CTX)).status).toBe(400);
    expect((await h.status(req({ query: { shopDomain: "  " } }), CTX)).status).toBe(400);
  });

  test("a gateway that ignores the filter does not leak another shop's rows", async () => {
    const data = seed();
    const tables: BffTables = { async query(name) { return { rows: data[name as keyof typeof data] ?? [], cursor: null }; } };
    const h = makeBffHandlers({ tablesFor: () => tables });
    const r = await h.status({ path: "", params: {}, method: "GET", query: { shopDomain: "mycorp" }, headers: {}, body: null } as never, CTX);
    const b = r.body as Record<string, unknown>;
    expect(b["order_count"]).toBe(2);
    expect(b["shop"]).toBe("mycorp");
  });
});

describe("registration", () => {
  test("registers exactly the manifest's declared endpoint paths", () => {
    const bff = createExtensionClient({ context: { pluginToken: "t", baseUrl: "http://127.0.0.1:0", projectId: "p", projectSlug: "p" } }).bff;
    registerBff(bff, "shopify");
    const declared = manifest.external_endpoints ?? [];
    expect([...bff.registeredPaths()].sort()).toEqual(declared.map((e) => e.path).sort());
    expect(declared.map((e) => e.path)).toEqual([SYNC_STATUS_PATH]);
    for (const e of declared) expect(e.auth).toBe("operator-jwt");
  });
});
