# Shopify

Shopify stores the orders, products, customers and inventory levels that your shop's webhooks report, as ids, totals, statuses and timestamps in your project's tables, and shows them on a read-only sync status page in the Console. The platform verifies every webhook before this extension sees it. The extension makes no call to Shopify.

## Contents

1. [Quick start](#1-quick-start)
2. [What it does and does not do](#2-what-it-does-and-does-not-do)
3. [Requirements](#3-requirements)
4. [Install and configure](#4-install-and-configure)
5. [Troubleshooting](#5-troubleshooting)
6. [What it stores and where it sends data](#6-what-it-stores-and-where-it-sends-data)
7. [Limits](#7-limits)
8. [Placeholders](#8-placeholders)
9. [Where to go next](#9-where-to-go-next)

## 1. Quick start

1. Enable the extension in your project and enter the Shopify custom app's secret for the webhook path in the Console ([section 4](#4-install-and-configure)).
2. Add `<webhook-url>` as the webhook address of the custom app in Shopify, and subscribe the topics you want.
3. Install the client: `npm install @k9o/core`.

Once a verified delivery has arrived for a shop, read its sync status through the extension's handle. It needs a caller with the `PROJECT_VIEWER` role or higher.

`snippets/illustrative/get-sync-status.ts`

Illustrative: shows the shape of the call. Replace the placeholders for your project.

```ts
// Read the connection and sync state of one shop.
// Needs a caller with the PROJECT_VIEWER role or higher.
import { createClient } from "@k9o/core";

const k9o = createClient({
  apiKey: process.env.K9O_API_KEY,
  orgSlug: "<org-slug>",
  projectSlug: "<project-slug>",
});

const shopify = k9o.extensions.get("shopify");

try {
  const state = await shopify.sync.status({ query: { shopDomain: "<shop-domain>" } });
  console.log(state.install_status, state.order_count, state.product_count, state.customer_count, state.inventory_item_count);
  for (const type of state.per_event_type) console.log(type.event_type, type.events_received, type.last_event_at);
} catch (error) {
  // invalid_request: shopDomain is missing. not_found: no webhook has been stored for that shop yet.
  console.log(`Error: ${error instanceof Error ? error.message : error}`);
}
```

The answer is `200` with `install_status`, the counts and `per_event_type`, or `404 not_found` when no webhook has been stored for the shop. The [usage guide](usage-guide.md) covers receiving events and privacy requests. More files are in [snippets/](snippets/).

## 2. What it does and does not do

It does:

- Store each verified webhook as a row: orders (`orders/create`, `updated`, `paid`, `cancelled`, `fulfilled`), products, customers, inventory levels, and refunds (which change the order's `financial_status`).
- Process a delivery once. A redelivery is ignored, and a webhook that arrives out of order never replaces a newer row.
- Answer Shopify's privacy webhooks on its own tables: `customers/redact`, `shop/redact` and `customers/data_request`.
- Refuse events for a shop after `app/uninstalled`, and show that shop as `revoked`.

It does not:

- Verify signatures or hold your webhook secret. The platform verifies `X-Shopify-Hmac-Sha256` with the secret you enter in the Console.
- Call Shopify. It connects no shop, backfills no history and makes no Admin API action (order, inventory or refund writes), and it has no install route. The manifest declares an egress permission and a `shopify-admin` credential role that no code uses.
- Store customer names, phone numbers, addresses or webhook payloads. The only personal data it keeps is the customer's email (lower-cased) and Shopify's numeric customer id.
- Delete rows for a platform end-user erasure. Only Shopify's privacy webhooks remove rows.
- Remember a delete that arrives before a late create: the next update restores the row.
- Offer settings or feature flags. The manifest declares none.

## 3. Requirements

- A Shopify custom app whose webhooks point at this extension's webhook URL, with the topics you want subscribed.
- The custom app's secret, entered in the Console for the webhook path. The platform keys the check with it.
- To read the status route: an operator token with `PROJECT_VIEWER` or higher.
- `@k9o/core`, the client the Quick start example imports.

## 4. Install and configure

Enable the extension in the project, enter the custom app's secret for the webhook path in the Console, and add the webhook URL to the custom app in Shopify. There are no settings to set. The first verified delivery for a shop creates its sync row; there is no install step in the extension.

Two routes are served:

| Route | Who calls it | Role |
|---|---|---|
| Webhook path `/shopify` | Shopify. The gateway verifies each delivery, and no operator token is involved. | none |
| `GET /sync/status?shopDomain=<shop-domain>` | An operator, or the Console on your behalf. | `PROJECT_VIEWER` or higher |

The platform sets the route URL. See the [API reference](api-reference.md).

## 5. Troubleshooting

| You see | Cause | Fix |
|---|---|---|
| `404 not_found` from the status route | No verified delivery has stored a row for that shop. | Send or wait for a webhook. |
| `400 invalid_request` from the status route | `shopDomain` is missing or blank. | Pass it. |
| No rows after a webhook | The platform rejected the signature, or the shop domain header is not a `.myshopify.com` domain. | Check the secret in the Console and the webhook's shop header. |
| Events ignored, `install_status` `revoked` | `app/uninstalled` was received for the shop. | None in the extension: nothing resets a revoked shop, and privacy webhooks still work. `shop/redact` removes the shop's rows, including this one. |
| Event type `unknown` in the ledger | A topic the extension does not store. | None; no entity row is written. |

## 6. What it stores and where it sends data

**Stores**, in seven tables of your project: an event ledger (id, type, shop, time), orders, products, customers (id, order count, state), inventory levels, sync state, and recorded data requests. Ids, totals, statuses and timestamps; no payload. Rows stay until a Shopify privacy webhook or a delete topic removes them; there is no retention window.

**Sends**: nothing. It makes no outbound call. The manifest names the host `{shop}.myshopify.com` for the `shopify-admin` credential role, and no code uses it.

## 7. Limits

| Limit | Value |
|---|---|
| Counts on the status page | exact up to 10,000 rows per table, then capped |
| Shop domain | lowercase letters, digits and hyphens, 1 to 60 characters, ending `.myshopify.com` |
| Redacted order ids per request | applied in groups of 100 |

## 8. Placeholders

| Placeholder | Meaning | Where to find it |
|---|---|---|
| `<gateway-url>`, `<project-slug>` | The project's gateway URL and slug. | Given by the platform for your project. |
| `<org-slug>` | The slug of your organization. | The Console, in the project settings. |
| `K9O_API_KEY` | The environment variable that holds your project API key. | Created by a project administrator in the Console. |
| `<shop-domain>` | The full shop domain, such as `my-shop.myshopify.com`. | Shopify admin. |
| `<operator-token>` | An operator token with the role the route needs. | Issued in the Console. |
| `<webhook-url>` | The webhook URL for the Shopify path. | Shown in the Console. |

## 9. Where to go next

- [Usage guide](usage-guide.md): receive events, read the status, handle privacy requests.
- [API reference](api-reference.md): route, tables, webhook behaviour and errors.
- [Snippets](snippets/): the code files the pages quote.
