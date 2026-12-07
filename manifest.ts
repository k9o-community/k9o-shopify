/**
 * k9o-shopify — Shopify store events and Admin API connector.
 *
 * Pattern B (Anchor-class). Webhooks are verified by the platform gateway (`shopify` scheme, base64 HMAC-SHA256 on
 * X-Shopify-Hmac-Sha256, keyed with the per-install secret the operator enters in the Console) and persisted into this
 * extension's tables. Calls to the Admin API go through the platform's authenticated send for one role, `shopify-admin`,
 * which the operator binds to a static Admin API access token (custom app) and pins to one shop host in the Console. The
 * extension holds no token, no client secret and no reference to either.
 *
 * Surfaces:
 *   - Runtime API `/api/shopify` — `GET /sync/status` for the Console page.
 *   - Webhook ingress `/shopify`, served by the function `host`.
 *   - Console iframe `iframe/console/index.html` — Connection and sync.
 *
 * Schema (k9o_<proj_id>_ext_shopify):
 *   - shopify_events:            event ledger (webhook id, topic, shop, time; no payload)
 *   - shopify_orders / _products / _customers / _inventory: materialised rows (ids, totals, statuses, timestamps)
 *   - shopify_sync_state:        per-shop progress and install status
 *   - shopify_privacy_requests:  recorded customers/data_request webhooks
 */

import type { Manifest } from "@k9o/extension-manifest";
import { MANIFEST_VERSION_V2_LAUNCH } from "@k9o/extension-manifest";

type FeatureFlagDeclaration = {
  readonly key: string;
  readonly default: boolean;
  readonly description: string;
  readonly scope: "project" | "extension" | "runtime";
};

type WebhookIngressDeclaration = {
  readonly path: string;
  readonly signature_scheme: "shopify";
  readonly signature_header: "X-Shopify-Hmac-Sha256";
  /** Vestigial: names no secret and nothing resolves it (the gateway verifies against the per-path secret the operator enters). */
  readonly signing_secret_ref: string;
  readonly enabled: boolean;
};

export const manifest: Manifest & {
  readonly webhook_ingress?: readonly WebhookIngressDeclaration[];
  readonly feature_flags?: readonly FeatureFlagDeclaration[];
} = {
  manifest_version: MANIFEST_VERSION_V2_LAUNCH,
  slug: "shopify",
  name: "Shopify",
  version: "2.0.9",
  publisher: {
    name: "Kilimanjaro",
    url: "https://kilimanjaro.dev"
  },
  description:
    "Shopify orders, products, customers and inventory levels stored in your project's tables from verified webhooks, as ids, totals, statuses and timestamps, with a read-only sync status page.",
  permissions: [
    // No documents, collections, attributes or webhooks grants. `tables write` covers upsert, insert,
    // update and delete on this extension's own tables, which the webhook handler uses.
    { domain: "tables", action: "read", qualifier: "_self" },
    { domain: "tables", action: "write", qualifier: "_self" },
    { domain: "tables", action: "schema", qualifier: "_self" },
    // The platform sends Admin API requests for this one role; the extension names a path and never a host or a token.
    { domain: "egress", action: "authenticated_send", qualifier: ["shopify-admin"] },
  ],
  // The role is bound to a static Admin API access token and pinned to one shop host by the operator in the Console.
  // A role has one binding per install, so one install sends to one shop; webhooks and tables are keyed by shop and are not limited by this.
  requires: [{ role: "shopify-admin", shape: "bearer", issuer: "shopify", destination_hosts: ["{shop}.myshopify.com"] }],
  // The platform verifies every delivery before the function runs: `shopify` scheme, base64 HMAC-SHA256 on X-Shopify-Hmac-Sha256.
  // The secret is a per-install customer secret the operator enters in the Console; it never reaches the extension.
  webhook_ingress: [
    { path: "/shopify", signature_scheme: "shopify", signature_header: "X-Shopify-Hmac-Sha256", signing_secret_ref: "kibo://webhook-secrets/shopify", enabled: true },
  ],
  external_endpoints: [
    {
      method: "GET",
      path: "/sync/status",
      auth: "operator-jwt",
      min_role: "PROJECT_VIEWER",
      description: "Connection and sync state of one connected Shopify shop for the Console page: counts, events by type. Makes no Shopify call.",
    },
  ],
  surfaces: {
    // Console UI: one page, framed by the Console (`bun run build:iframe` -> static/iframe/console/).
    //   /extensions-admin/shopify/shops/:shop_domain/state -> Connection and sync (Architect + Scout)
    // Connect and install belong to the Console, so the page has no install wizard.
    console: {
      routes: ["/extensions-admin/shopify/shops/:shop_domain/state"],
      // `bundle` is required by the SDK's ConsoleSurface type; the Console serves iframe_path (same as stripe).
      bundle: "./dist/console.js",
      iframe_path: "iframe/console/index.html",
    },
    // `function` names the sandbox function that serves the Console's BFF route.
    runtime_api: { spec: "./openapi.yaml", function: "host" },
    background_logic: {
      runtime_tier: "wasm",
      functions: [
        {
          name: "host",
          runtime: "bun",
          tier: "sandbox",
          entry_point: "function/main.ts",
          description: "Serves the Console's read-only sync status route and the verified Shopify webhook path; stateless, reads and writes only shopify_* tables.",
        },
      ],
    },
  },
  schema: {
    tables: [
      "shopify_events",
      "shopify_orders",
      "shopify_products",
      "shopify_customers",
      "shopify_inventory",
      "shopify_sync_state",
      "shopify_privacy_requests",
    ],
    migrations: "./migrations/",
  },
  // Personal data, one entry per table. The extension keeps no name, phone or address; what it keeps about a
  // person is the email Shopify returns (trimmed, lower-cased; the `contact` subject) and Shopify's numeric customer id
  // (an identifier, never a subject).
  personal_data: [
    {
      table: "shopify_customers",
      subject_kind: "contact",
      subject_column: "email",
      columns: [
        { name: "email", class: "contact" },
        { name: "customer_id", class: "identifier" },
      ],
    },
    {
      table: "shopify_orders",
      subject_kind: "contact",
      subject_column: "email",
      columns: [
        { name: "email", class: "contact" },
        { name: "customer_id", class: "identifier" },
        { name: "total_price", class: "financial" },
      ],
    },
    {
      table: "shopify_privacy_requests",
      subject_kind: "contact",
      subject_column: "email",
      columns: [
        { name: "email", class: "contact" },
        { name: "customer_id", class: "identifier" },
      ],
    },
    // Ids, statuses, counters and timestamps only; no column names a person.
    { table: "shopify_events", no_personal_data: true },
    { table: "shopify_products", no_personal_data: true },
    { table: "shopify_inventory", no_personal_data: true },
    { table: "shopify_sync_state", no_personal_data: true },
  ],
  attribution: {
    built_by: "kilimanjaro",
  },
  listing: {
    tagline: "Shopify orders, products, and customers in your project.",
    documentation_url: "https://github.com/k9o-community/k9o-shopify/docs/",
    long_description: `**Shopify store events in your project's tables.** The platform verifies every webhook with the \`X-Shopify-Hmac-Sha256\` signature (base64 HMAC-SHA256 of the raw body, keyed with your custom app's secret, which you enter in the Console and which the extension never holds) before anything is stored.

Orders, products, customers and inventory levels are kept in dedicated tables (\`shopify_orders\` keyed by shop and order id, \`shopify_products\`, \`shopify_customers\`, \`shopify_inventory\`), with an event ledger (\`shopify_events\`) that makes a redelivered webhook a no-op. Webhooks arrive in any order; a row is replaced only by a newer event. A refund updates the order's financial status.

The tables hold ids, totals, statuses and timestamps. They hold the customer's email (lower-cased) on customer, order and privacy-request rows. They do not hold customer names, phone numbers or addresses, or the webhook payload.

Shopify's privacy webhooks are answered on these tables: \`customers/redact\` removes a customer's rows and clears the customer id and email on their orders, \`shop/redact\` removes every row for the shop, and \`customers/data_request\` is recorded for you to act on. These tables are not part of the platform's end-user erasure. After \`app/uninstalled\` the extension refuses further events for that shop.`,
    categories_secondary: ["ecommerce", "retail", "automation"],
    keywords: ["shopify", "ecommerce", "orders", "products", "customers", "webhooks"],
  } as Manifest["listing"] & {
    readonly app_icon_url?: string;
    readonly banner_url?: string;
    readonly preview_urls?: readonly string[];
  },
};
