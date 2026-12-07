/**
 * k9o-shopify: BFF handler for the Console iframe, `GET /sync/status`.
 *
 * It calls Shopify nowhere. It reads this extension's own tables through the project tables client, and builds the
 * response field by field from an allowlist: only the columns named in the `select` lists below are read, and only the
 * fields of `SyncStatusView` leave here. Scope, webhook ids, customer emails, order contents and any token never do.
 * Query strings and bodies are never logged.
 *
 * Left unbuilt (they call Shopify, and wait on the platform's send route): `POST /install/start`, `POST /install/complete`,
 * `POST /uninstall`, `POST /sync/backfill`, and the outbound Admin API actions.
 */
import type { BffHandler, BffNamespace } from "@k9o/extension-runtime";
import { createExtensionClient } from "@k9o/extension-runtime";

export const SYNC_STATUS_PATH = "/sync/status";

/** Rows read per page and pages read per count. Counts are exact up to PAGE_SIZE * MAX_PAGES rows per table. */
const PAGE_SIZE = 1000;
const MAX_PAGES = 10;

/** The slice of `k9o.tables` this handler reads (structural; the real client also returns a page cursor). */
export type BffTables = {
  query(
    tableName: string,
    filter?: Record<string, unknown>,
    opts?: {
      select?: string[];
      order?: Array<{ field: string; dir: "asc" | "desc" }>;
      limit?: number;
      cursor?: string;
    },
  ): Promise<{ rows: Array<Record<string, unknown>>; cursor?: string | null }>;
};

export type PerEventTypeView = { event_type: string; events_received: number; last_event_at?: number };

export type SyncStatusView = {
  shop: string;
  install_status: "active" | "revoked";
  /** Epoch seconds. */
  installed_at?: number;
  /** Epoch seconds. */
  last_event_at?: number;
  order_count: number;
  product_count: number;
  customer_count: number;
  inventory_item_count: number;
  per_event_type: PerEventTypeView[];
};

function reply(status: number, code: string, message: string) {
  return { status, body: { code, message } };
}

function firstQuery(v: string | string[] | undefined): string {
  const s = Array.isArray(v) ? v[0] : v;
  return typeof s === "string" ? s.trim() : "";
}

/** Reads rows matching `filter` page by page, keeping only the selected columns, up to the page cap. */
async function scan(
  tables: BffTables,
  table: string,
  scopeField: string,
  shop: string,
  select: string[],
): Promise<Array<Record<string, unknown>>> {
  const out: Array<Record<string, unknown>> = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const res = await tables.query(table, { [scopeField]: shop }, {
      select,
      limit: PAGE_SIZE,
      ...(cursor !== undefined ? { cursor } : {}),
    });
    // A gateway that ignores the filter must not count another shop's rows.
    for (const r of res.rows) if (r[scopeField] === shop) out.push(r);
    if (res.cursor === undefined || res.cursor === null || res.cursor === "" || res.rows.length === 0) break;
    cursor = res.cursor;
  }
  return out;
}

function toMs(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string") {
    const t = Date.parse(v);
    if (Number.isFinite(t)) return t;
  }
  return undefined;
}

const toSec = (ms: number | undefined): number | undefined => (ms === undefined ? undefined : Math.floor(ms / 1000));

/** Builds the view the Console page reads, from the shop's own rows only. Null when the shop has no sync row. */
export async function buildSyncStatus(tables: BffTables, shop: string): Promise<SyncStatusView | null> {
  const { rows } = await tables.query(
    "shopify_sync_state",
    { shop },
    { select: ["shop", "install_status", "installed_at", "last_event_received"], limit: 2 },
  );
  const state = rows.find((r) => r["shop"] === shop);
  if (!state) return null;

  const [orders, products, customers, inventory, events] = await Promise.all([
    scan(tables, "shopify_orders", "shop", shop, ["shop", "order_id"]),
    scan(tables, "shopify_products", "shop", shop, ["shop", "product_id"]),
    scan(tables, "shopify_customers", "shop", shop, ["shop", "customer_id"]),
    scan(tables, "shopify_inventory", "shop", shop, ["shop", "inventory_item_id"]),
    scan(tables, "shopify_events", "shop_domain", shop, ["shop_domain", "event_type", "received_at"]),
  ]);

  const byType = new Map<string, { n: number; last?: number }>();
  let newest: number | undefined;
  for (const e of events) {
    const type = typeof e["event_type"] === "string" ? e["event_type"] : "";
    if (type === "") continue;
    const at = toMs(e["received_at"]);
    const cur = byType.get(type) ?? { n: 0 };
    cur.n += 1;
    if (at !== undefined && (cur.last === undefined || at > cur.last)) cur.last = at;
    byType.set(type, cur);
    if (at !== undefined && (newest === undefined || at > newest)) newest = at;
  }

  const perEventTypeRows: PerEventTypeView[] = [...byType.entries()]
    .sort((a, b) => b[1].n - a[1].n || a[0].localeCompare(b[0]))
    .map(([type, v]) => ({
      event_type: type,
      events_received: v.n,
      ...(v.last !== undefined ? { last_event_at: toSec(v.last) as number } : {}),
    }));

  const installedSec = toSec(toMs(state["installed_at"]));
  const lastSec = toSec(toMs(state["last_event_received"]) ?? newest);

  return {
    shop,
    install_status: state["install_status"] === "revoked" ? "revoked" : "active",
    ...(installedSec !== undefined ? { installed_at: installedSec } : {}),
    ...(lastSec !== undefined ? { last_event_at: lastSec } : {}),
    order_count: orders.length,
    product_count: products.length,
    customer_count: customers.length,
    inventory_item_count: inventory.length,
    per_event_type: perEventTypeRows,
  };
}

export type BffDeps = {
  /** Builds the tables client for one dispatch from its `ctx.client`. */
  tablesFor: (ctx: Parameters<BffHandler>[1]) => BffTables;
};

export function makeBffHandlers(deps: BffDeps): { status: BffHandler } {
  const status: BffHandler = async (req, ctx) => {
    const shop = firstQuery(req.query["shopDomain"]);
    if (shop === "") return reply(400, "invalid_request", "shopDomain is required.");
    const view = await buildSyncStatus(deps.tablesFor(ctx), shop);
    if (view === null) return reply(404, "not_found", "No Shopify shop with that domain is connected.");
    return { status: 200, body: view };
  };
  return { status };
}

/** Registers the Console BFF handlers. The paths are exactly the manifest's declared external endpoints. */
export function registerBff(bff: BffNamespace, extensionSlug: string): void {
  const { status } = makeBffHandlers({
    tablesFor: (ctx) =>
      createExtensionClient({
        context: { ...ctx.client, extensionSlug: ctx.client.extensionSlug ?? extensionSlug },
      }).tables as unknown as BffTables,
  });
  bff.handle(SYNC_STATUS_PATH, status);
}
