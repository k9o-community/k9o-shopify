/**
 * k9o-shopify 2.0.0: nothing credentialed in the extension. Every Shopify request goes to the platform's authenticated
 * send for the `shopify-admin` role, naming a path and never a host or a token.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, existsSync } from "node:fs";
import type { ExtensionClient } from "@k9o/extension-runtime";
import { manifest } from "../manifest.ts";
import { backfillEntity } from "../src/backfill.ts";
import { outbound } from "../src/outbound.ts";
import { ShopifyError } from "../src/errors.ts";
import { ADMIN_PATH_PREFIX, SHOPIFY_ROLE, credentialsSender, refusingSender, senderFor } from "../src/transport.ts";

type Sent = { role: string; method: string; path: string; headers?: Record<string, string>; body?: string };

function clientWith(respond: (req: Sent) => { status: number; body: string }): { client: ExtensionClient; sent: Sent[] } {
  const sent: Sent[] = [];
  const client = {
    audit: { emit: async () => undefined },
    credentials: {
      async send(role: string, req: Omit<Sent, "role">) {
        const s = { role, ...req };
        sent.push(s);
        const r = respond(s);
        return { status: r.status, headers: {}, body: new TextEncoder().encode(r.body) };
      },
    },
  } as unknown as ExtensionClient;
  return { client, sent };
}

const CTX = { shopDomain: "acme-store.myshopify.com" };

describe("the manifest declares one role, bound by the operator", () => {
  test("requires shopify-admin: bearer, the shopify issuer, one shop host pattern; and the one egress grant", () => {
    const m = manifest as unknown as { requires?: Record<string, unknown>[] };
    expect(m.requires).toEqual([{ role: "shopify-admin", shape: "bearer", issuer: "shopify", destination_hosts: ["{shop}.myshopify.com"] }]);
    expect(manifest.permissions.filter((p) => p.domain === "egress").map((p) => JSON.stringify([p.action, p.qualifier]))).toEqual(['["authenticated_send",["shopify-admin"]]']);
  });
});

describe("transport", () => {
  test("an outbound call names the role and a path under the Admin API prefix: no host, no token header", async () => {
    const { client, sent } = clientWith(() => ({ status: 201, body: JSON.stringify({ order: { id: 1 } }) }));
    const res = await outbound.orders.create({ shopDomain: CTX.shopDomain, lineItems: [{ variantId: "v", quantity: 1, price: "1.00" }] }, CTX, client);
    expect(res.ok).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.role).toBe(SHOPIFY_ROLE);
    expect(sent[0]!.path).toBe(`${ADMIN_PATH_PREFIX}/orders.json`);
    expect(JSON.stringify(sent[0])).not.toMatch(/https?:|myshopify|access-token|shpat|authorization/i);
  });

  test("backfill pages through the same route, a path with the cursor and nothing else", async () => {
    const { client, sent } = clientWith(() => ({ status: 200, body: JSON.stringify({ orders: [{ id: 5 }] }) }));
    const r = await backfillEntity({ ctx: CTX, entity: "orders", maxRecords: 100 }, client);
    expect(r).toMatchObject({ fetched: 1, lastSeenId: 5, exhausted: true });
    expect(sent[0]).toMatchObject({ role: SHOPIFY_ROLE, method: "GET" });
    expect(sent[0]!.path).toMatch(/^\/admin\/api\/[\d-]+\/orders\.json\?limit=250&since_id=0/);
    expect(JSON.stringify(sent)).not.toMatch(/https?:|myshopify|access-token|shpat/i);
  });

  test("a 401 reads as the app being uninstalled and a 429 as rate limited", async () => {
    const a = clientWith(() => ({ status: 401, body: "nope" }));
    await expect(outbound.orders.cancel({ shopDomain: CTX.shopDomain, orderId: 1 }, CTX, a.client)).rejects.toMatchObject({ code: "SHOPIFY_APP_UNINSTALLED" });
    const b = clientWith(() => ({ status: 429, body: "slow" }));
    await expect(outbound.orders.cancel({ shopDomain: CTX.shopDomain, orderId: 1 }, CTX, b.client)).rejects.toMatchObject({ code: "SHOPIFY_API_RATE_LIMITED" });
  });

  test("with no credentials namespace the sender refuses, and nothing is sent", async () => {
    const client = { audit: { emit: async () => undefined } } as unknown as ExtensionClient;
    expect(senderFor(client)).toBe(refusingSender);
    await expect(outbound.orders.cancel({ shopDomain: CTX.shopDomain, orderId: 1 }, CTX, client)).rejects.toBeInstanceOf(ShopifyError);
    await expect(outbound.orders.cancel({ shopDomain: CTX.shopDomain, orderId: 1 }, CTX, client)).rejects.toMatchObject({ code: "SHOPIFY_CREDENTIAL_UNAVAILABLE", httpStatus: 503 });
  });

  test("credentialsSender decodes the response body and passes the request through as given", async () => {
    let seen: unknown;
    const sender = credentialsSender({
      async send(role, req) {
        seen = { role, req };
        return { status: 200, headers: { a: "b" }, body: new TextEncoder().encode('{"ok":true}') };
      },
    });
    const res = await sender.send("shopify-admin", { method: "GET", path: "/admin/api/x/y.json" });
    expect(res).toEqual({ status: 200, headers: { a: "b" }, body: '{"ok":true}' });
    expect(seen).toEqual({ role: "shopify-admin", req: { method: "GET", path: "/admin/api/x/y.json" } });
  });
});

describe("nothing credentialed remains", () => {
  const srcFiles = () => readdirSync(new URL("../src/", import.meta.url)).filter((f) => f.endsWith(".ts") || f.endsWith(".tsx"));

  test("no source file uses kibo, k9o.fetch, a client secret, an access token or the vendor host", () => {
    for (const f of srcFiles()) {
      const src = readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
      expect(src, f).not.toMatch(/\bkibo\b|k9o\.fetch|client_?secret|SHOPIFY_CLIENT|accessToken|access_token|X-Shopify-Access-Token|https:\/\/\$\{/i);
    }
  });

  test("the OAuth modules and the install routes are gone", () => {
    expect(existsSync(new URL("../src/oauth.ts", import.meta.url))).toBe(false);
    expect(existsSync(new URL("../src/oauth-redirect.ts", import.meta.url))).toBe(false);
    const api = readFileSync(new URL("../openapi.yaml", import.meta.url), "utf8");
    expect(api).not.toMatch(/\/install:|\/uninstall:|oauthCode/);
  });
});
