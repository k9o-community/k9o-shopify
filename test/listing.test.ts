import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { manifest } from "../manifest.ts";

// The public text of this extension states only what the packaged function serves. These tests pin the
// listing, the manifest and package descriptions and the OpenAPI text against claims the code does not back.

const root = new URL("..", import.meta.url);
const pkg = JSON.parse(readFileSync(new URL("package.json", root), "utf8")) as { description: string };
const openapi = readFileSync(new URL("openapi.yaml", root), "utf8");
const listing = manifest.listing as unknown as {
  tagline: string;
  long_description: string;
  documentation_url?: string;
  keywords?: readonly string[];
};

const publicText = [
  manifest.description,
  listing.tagline,
  listing.long_description,
  (listing.keywords ?? []).join(" "),
  pkg.description,
  openapi,
].join("\n");

// Claims the code at HEAD does not back, removed from the public text.
const REMOVED_CLAIMS: readonly string[] = [
  "bidirectional",
  "OAuth-installed",
  "Anchor-class",
  "Pattern B",
  "W" + "2 Commit",
  "W" + "6 PL",
  "broad" + "cast-006",
  "POST /webhook",
  "Install via Shopify"
];

const UNSERVED_PATHS: readonly string[] = [];
const SERVED_PATHS: readonly string[] = ["/shopify", "/sync/status"];

function pathBlock(path: string): string {
  const start = openapi.indexOf(`\n  ${path}:\n`);
  if (start < 0) throw new Error(`openapi.yaml has no path ${path}`);
  const rest = openapi.slice(start + 1);
  const next = rest.slice(1).search(/\n  \S/);
  return next < 0 ? rest : rest.slice(0, next + 1);
}

describe("listing", () => {
  test("the tagline is 64 characters or fewer", () => {
    expect(listing.tagline.length).toBeGreaterThan(0);
    expect(listing.tagline.length).toBeLessThanOrEqual(64);
  });

  test("the manifest description is 280 characters or fewer", () => {
    expect(manifest.description.length).toBeLessThanOrEqual(280);
  });

  test("documentation_url is the docs folder of this extension's repository", () => {
    expect(listing.documentation_url).toBe(`https://github.com/k9o-community/k9o-${manifest.slug}/docs/`);
  });

  test("removed claims are absent from the manifest, package and OpenAPI text", () => {
    const lower = publicText.toLowerCase();
    for (const claim of REMOVED_CLAIMS) expect(lower.includes(claim.toLowerCase()) ? claim : null).toBeNull();
  });

  test("public text has no status words, internal names or banned words", () => {
    expect(/coming soon|\bproduct\b|\bhonest/i.test(publicText)).toBe(false);
  });

  test("every handler-less path says so in the plain form; served paths do not", () => {
    for (const path of UNSERVED_PATHS) expect(pathBlock(path)).toContain("No handler is registered for this operation.");
    for (const path of SERVED_PATHS) expect(pathBlock(path)).not.toContain("No handler is registered for this operation.");
  });

  test("neither the listing text nor the openapi file carries status language", () => {
    const text = [manifest.description, manifest.listing?.tagline ?? "", (manifest.listing as { long_description?: string; description?: string } | undefined)?.long_description ?? "", (manifest.listing as { description?: string } | undefined)?.description ?? "", openapi].join("\n");
    for (const re of [/not served/i, /this release/i, /later release/i, /coming soon/i, /declared and not/i]) expect([re.source, re.test(text)]).toEqual([re.source, false]);
    const long = ((manifest.listing as { long_description?: string } | undefined)?.long_description ?? "");
    expect(/\byet\b/i.test(long)).toBe(false);
  });
});
