/**
 * Console UI tests: route map, route choice from the host context, the Console bridge, and the empty state.
 * Bun test environment: no DOM (typeof window === "undefined").
 */

import { describe, expect, test } from "bun:test";
import { createElement } from "react";
// @ts-expect-error react-dom/server ships no types here (only used by this test)
import { renderToStaticMarkup } from "react-dom/server";
import { ConnectionAndSync, ConnectionView, _stateForLoadError, CONSOLE_ROUTES_MAP, resolveRoute, _fmtEpoch, _needsSelection } from "../src/console.tsx";
import type { SyncStateData } from "../src/console.tsx";
import { createHost, applyTheme, ApiError } from "../src/ui/host.ts";
import { manifest } from "../manifest.ts";

describe("CONSOLE_ROUTES_MAP", () => {
  test("the install route is not served by the iframe (the Console owns connect)", () => {
    expect("/extensions-admin/shopify/install" in CONSOLE_ROUTES_MAP).toBe(false);
  });
  test("exactly one route, the shop state page", () => {
    expect(Object.keys(CONSOLE_ROUTES_MAP)).toEqual(["/extensions-admin/shopify/shops/:shop_domain/state"]);
    expect(CONSOLE_ROUTES_MAP["/extensions-admin/shopify/shops/:shop_domain/state"]).toBe(ConnectionAndSync);
  });
  test("manifest declares exactly the routes the iframe serves, and an iframe_path", () => {
    const c = manifest.surfaces?.console;
    expect([...(c?.routes ?? [])].sort()).toEqual(Object.keys(CONSOLE_ROUTES_MAP).sort());
    expect(c?.iframe_path).toBe("iframe/console/index.html");
  });
  test("ConnectionAndSync is a function component", () => {
    expect(typeof ConnectionAndSync).toBe("function");
  });
  test("SyncStateData accepts the BFF response shape", () => {
    const sample: SyncStateData = { shop: "mycorp", install_status: "active", order_count: 1, product_count: 2, customer_count: 3, inventory_item_count: 4, per_event_type: [] };
    expect(sample.shop).toBe("mycorp");
  });
});

// ---------------------------------------------------------------------------
// Iframe route choice + Console host bridge
// ---------------------------------------------------------------------------



describe("resolveRoute — view from the host's route string", () => {
  test("the state page carries its shop domain", () => {
    expect(resolveRoute("shops/mycorp/state")).toEqual({ view: "state", params: { shop_domain: "mycorp" } });
    expect(resolveRoute("shops/my%2Fcorp/state")).toEqual({ view: "state", params: { shop_domain: "my/corp" } });
  });
  test("leading and trailing slashes are ignored", () => {
    expect(resolveRoute("/shops/mycorp/state/").params).toEqual({ shop_domain: "mycorp" });
    expect(resolveRoute("//shops/mycorp/state//").params).toEqual({ shop_domain: "mycorp" });
  });
  test("absent, empty or unknown routes show the page without a shop", () => {
    for (const r of [undefined, "", "/", "install", "accounts/acct_1", "accounts//state", "accounts/a/b/state", "accounts/%E0%A4%A/state"]) {
      expect(resolveRoute(r)).toEqual({ view: "state", params: {} });
    }
  });
});

test("_fmtEpoch shows a dash for a missing time", () => {
  expect(_fmtEpoch(undefined)).toBe("—");
});

type Listener = (e: { source: unknown; origin: string; data: unknown }) => void;
function fakeWindow() {
  const listeners: Listener[] = [];
  const sent: { msg: any; origin: string }[] = [];
  const parent = { postMessage: (msg: unknown, origin: string) => sent.push({ msg, origin }) };
  const win = {
    parent,
    document: { documentElement: { classList: { add() {}, remove() {} }, style: { setProperty() {} } } },
    addEventListener: (_: string, l: Listener) => listeners.push(l),
    removeEventListener: () => {},
  };
  const deliver = (origin: string, data: unknown, source: unknown = parent) => listeners.forEach((l) => l({ source, origin, data }));
  return { win: win as unknown as Window, sent, deliver };
}

describe("createHost — Console bridge", () => {
  test("acks the context, pins the Console origin and sends nothing to '*'", async () => {
    const { win, sent, deliver } = fakeWindow();
    const host = createHost(win);
    deliver("https://console.example", { type: "k9o:host:context", payload: { projectSlug: "p" } });
    await host.whenReady();
    expect(sent[0]).toEqual({ msg: { type: "k9o:ext:ack" }, origin: "https://console.example" });
    host.toast("success", "Done.");
    expect(sent[1]?.origin).toBe("https://console.example");
    expect(sent.every((s) => s.origin !== "*")).toBe(true);
  });

  test("an api call resolves with the host's answer and rejects with its error", async () => {
    const { win, sent, deliver } = fakeWindow();
    const host = createHost(win);
    deliver("https://console.example", { type: "k9o:host:context", payload: {} });
    const ok = host.api("GET", "/sync/status");
    const id = (sent.at(-1)!.msg.payload as { requestId: string }).requestId;
    deliver("https://console.example", { type: "k9o:host:api-response", payload: { requestId: id, ok: true, status: 200, data: { a: 1 } } });
    expect(await ok).toEqual({ status: 200, data: { a: 1 } });

    const bad = host.api("GET", "/sync/status?shopDomain=mycorp");
    const id2 = (sent.at(-1)!.msg.payload as { requestId: string }).requestId;
    deliver("https://console.example", { type: "k9o:host:api-response", payload: { requestId: id2, ok: false, status: 503, error: { code: "X", message: "down" } } });
    await expect(bad).rejects.toMatchObject({ code: "X", status: 503, message: "down" });
  });

  test("a reply from another origin or another window is ignored", async () => {
    const { win, sent, deliver } = fakeWindow();
    const host = createHost(win);
    deliver("https://console.example", { type: "k9o:host:context", payload: {} });
    const p = host.api("GET", "/x");
    const id = (sent.at(-1)!.msg.payload as { requestId: string }).requestId;
    const reply = { type: "k9o:host:api-response", payload: { requestId: id, ok: true, status: 200, data: {} } };
    deliver("https://evil.example", reply);
    deliver("https://console.example", reply, {});
    let settled = false;
    void p.then(() => (settled = true), () => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);
    host.dispose();
    await expect(p).rejects.toBeInstanceOf(ApiError);
  });

  test("refuses to call before the Console has answered", async () => {
    const { win } = fakeWindow();
    await expect(createHost(win).api("GET", "/x")).rejects.toMatchObject({ code: "API_NO_HOST" });
  });
});

test("applyTheme writes only custom properties", () => {
  const set: Record<string, string> = {};
  const cls = new Set<string>();
  const root = { style: { setProperty: (k: string, v: string) => (set[k] = v) }, classList: { add: (c: string) => cls.add(c), remove: (c: string) => cls.delete(c) } } as unknown as HTMLElement;
  applyTheme(root, { tokens: { "--color-text-primary": "#fff", color: "red" }, theme: "dark" });
  expect(set).toEqual({ "--color-text-primary": "#fff" });
  expect(cls.has("dark")).toBe(true);
});

describe("createHost — route from the context", () => {
  const ctx = (route?: unknown) => ({ type: "k9o:host:context", payload: route === undefined ? {} : { route } });

  test("a context without a route gives an empty route", async () => {
    const { win, deliver } = fakeWindow();
    const host = createHost(win);
    expect(host.route()).toBe("");
    deliver("https://console.example", ctx());
    expect((await host.whenReady()).route).toBe("");
    expect(host.route()).toBe("");
  });

  test("reads the route and notifies when a later context changes it", async () => {
    const { win, deliver } = fakeWindow();
    const host = createHost(win);
    const seen: string[] = [];
    host.onRoute((r) => seen.push(r));
    deliver("https://console.example", ctx("shops/mycorp/state"));
    await host.whenReady();
    expect(host.route()).toBe("shops/mycorp/state");
    deliver("https://console.example", ctx("shops/mycorp/state"));
    deliver("https://console.example", ctx("shops/other/state"));
    deliver("https://console.example", ctx());
    expect(seen).toEqual(["shops/mycorp/state", "shops/other/state", ""]);
  });

  test("a non-string route is ignored and unsubscribe stops notifications", () => {
    const { win, deliver } = fakeWindow();
    const host = createHost(win);
    const seen: string[] = [];
    const off = host.onRoute((r) => seen.push(r));
    deliver("https://console.example", ctx(42));
    expect(host.route()).toBe("");
    off();
    deliver("https://console.example", ctx("shops/a/state"));
    expect(seen).toEqual([]);
  });

  test("a context from another window does not change the route", () => {
    const { win, deliver } = fakeWindow();
    const host = createHost(win);
    deliver("https://console.example", ctx("shops/a/state"), {});
    expect(host.route()).toBe("");
  });
});

// ---------------------------------------------------------------------------
// Empty shop: no API call, empty state
// ---------------------------------------------------------------------------

describe("ConnectionAndSync without a shop", () => {
  test("_needsSelection is true for undefined, empty and blank, false for a real domain", () => {
    expect(_needsSelection(undefined)).toBe(true);
    expect(_needsSelection("")).toBe(true);
    expect(_needsSelection("  ")).toBe(true);
    expect(_needsSelection("mycorp")).toBe(false);
  });

  test("an empty shop renders the empty state, no install wizard, and issues no api() call", () => {
    const calls: unknown[][] = [];
    const host = { api: async (...a: unknown[]) => { calls.push(a); return { data: {} }; }, toast: () => {} };
    const html = renderToStaticMarkup(createElement(ConnectionAndSync as never, { host, params: {} } as never));
    expect(html).toContain("Connection and sync");
    expect(html).toContain("No shop selected");
    expect(html).not.toContain("Connect via Shopify");
    expect(html).not.toMatch(/product/i);
    expect(calls).toHaveLength(0);
  });

  test("with a shop the page renders its header and the shop", () => {
    const host = { api: async () => ({ data: {} }), toast: () => {} };
    const html = renderToStaticMarkup(createElement(ConnectionAndSync as never, { host, params: { shop_domain: "mycorp" } } as never));
    expect(html).not.toContain("No shop selected");
    expect(html).toContain("mycorp");
  });
});

describe("a 404 from the status route is an empty state, not an error", () => {
  test("404 maps to empty; other failures keep the error notice", () => {
    expect(_stateForLoadError(new ApiError("not_found", "not found", 404))).toEqual({ status: "empty" });
    expect(_stateForLoadError(new ApiError("X", "down", 503))).toEqual({ status: "error", message: "down" });
    expect(_stateForLoadError(new Error("boom"))).toEqual({ status: "error", message: "boom" });
  });

  test("the empty state renders the notice-free message and keeps Refresh", () => {
    const html = renderToStaticMarkup(createElement(ConnectionView as never, { shopDomain: "mycorp", dash: { status: "empty" }, onRefresh: () => {} } as never));
    expect(html).toContain("No sync recorded yet");
    expect(html).toContain("This shop has not synced yet.");
    expect(html).toContain("Refresh");
    expect(html).not.toContain("Couldn&#x27;t load");
    expect(html).not.toContain("Couldn't load");
  });

  test("an error still shows the red notice", () => {
    const html = renderToStaticMarkup(createElement(ConnectionView as never, { shopDomain: "mycorp", dash: { status: "error", message: "down" }, onRefresh: () => {} } as never));
    expect(html).toMatch(/Couldn(&#x27;|')t load the sync state/);
    expect(html).not.toContain("No sync recorded yet");
  });
});
