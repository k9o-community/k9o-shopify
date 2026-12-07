import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { manifest } from "../manifest.ts";

const spec = Bun.YAML.parse(readFileSync(new URL("../openapi.yaml", import.meta.url), "utf8")) as {
  paths: Record<string, Record<string, unknown>>;
};

describe("manifest external_endpoints match openapi.yaml", () => {
  const eps = manifest.external_endpoints ?? [];
  test("one declared endpoint, operator-jwt, with a min_role", () => {
    expect(eps.map((e) => `${e.method} ${e.path}`)).toEqual(["GET /sync/status"]);
    for (const e of eps) {
      expect(e.auth).toBe("operator-jwt");
      expect(e.min_role).toBeTruthy();
    }
  });
  test("every declared endpoint is an operation in openapi.yaml", () => {
    for (const e of eps) expect(spec.paths[e.path]?.[e.method.toLowerCase()]).toBeDefined();
  });
  test("vendor-calling routes are not declared", () => {
    const paths = eps.map((e) => e.path);
    for (const p of ["/sync/backfill", "/install", "/uninstall"]) expect(paths).not.toContain(p);
  });
  test("the function that serves them exists", () => {
    const fn = manifest.surfaces?.runtime_api?.function;
    expect(fn).toBe("host");
    expect(manifest.surfaces?.background_logic?.functions?.map((f) => f.name)).toContain(fn as string);
  });
});

describe("openapi.yaml lists only the routes the function serves", () => {
  test("its paths are the declared endpoints plus the webhook ingress paths, and no others", () => {
    const served = [
      ...(manifest.external_endpoints ?? []).map((e) => e.path),
      ...((manifest as unknown as { webhook_ingress: Array<{ path: string }> }).webhook_ingress ?? []).map((w) => w.path),
    ].sort();
    expect(Object.keys(spec.paths).sort()).toEqual(served);
  });
  test("the function registers the webhook path and the status route", () => {
    const fn = readFileSync(new URL("../function/main.ts", import.meta.url), "utf8");
    expect(fn).toContain('webhookIngress.handle("/shopify"');
    expect(readFileSync(new URL("../src/bff.ts", import.meta.url), "utf8")).toContain("/sync/status");
  });
  test("no feature flags: none is read by the function", () => {
    expect((manifest as unknown as Record<string, unknown>)["feature_flags"]).toBeUndefined();
  });
});

describe("the public webhook URL", () => {
  test("no declared webhook path starts with /webhooks/: the gateway serves <ext>/webhooks/<path>, so that would read webhooks twice", () => {
    const decl = (manifest as unknown as { webhook_ingress?: Array<{ path: string }> }).webhook_ingress ?? [];
    expect(decl.length).toBeGreaterThan(0);
    for (const w of decl) expect(w.path.startsWith("/webhooks/"), w.path).toBe(false);
  });
});
