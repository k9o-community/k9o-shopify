# Shopify usage guide

Tasks, in the order you do them. The calls are in the [API reference](api-reference.md); the placeholders are in the [README](README.md#8-placeholders). The status snippet calls the extension through its handle, `k9o.extensions.get("shopify")` on the `@k9o/core` client, and needs a caller with `PROJECT_VIEWER` or higher. The handle method is the operation's `x-k9o-method` in `openapi.yaml`, written `group.verb`: the status route is `sync.status`. The input object holds the route's query parameters under `query`, and no other key; the result holds the fields of its `200` answer. The webhook operation is declared as `webhooks.receive`; the platform receives it, so there is nothing to call from a client. A handle method sends one request to the extension's declared route, with the caller's credential, and the gateway admits operator sessions only.

## Contents

1. [Receive shop events](#1-receive-shop-events)
2. [Read the sync status of a shop](#2-read-the-sync-status-of-a-shop)
3. [Handle privacy requests](#3-handle-privacy-requests)
4. [Stop receiving events for a shop](#4-stop-receiving-events-for-a-shop)

## 1. Receive shop events

**Goal**: store a shop's orders, products, customers and inventory levels.

**Before you start**: the extension is enabled, the custom app's secret is entered in the Console for the webhook path, and the custom app's webhooks point at `<webhook-url>`.

1. In Shopify, subscribe the custom app to the topics you want: `orders/create`, `orders/updated`, `orders/paid`, `orders/cancelled`, `orders/fulfilled`, `products/create`, `products/update`, `products/delete`, `customers/create`, `customers/update`, `customers/delete`, `inventory_levels/update`, `refunds/create`, `app/uninstalled`.

**Check**: the order is in `shopify_orders` under your shop, and `shopify_events` has one row for the delivery. Sending the same delivery again changes nothing: the ledger key is the gateway's delivery id (a hash of the path and signed body). An `orders/updated` with an older `updated_at` than the stored row is ignored. A `refunds/create` sets the order's `financial_status` to `refunded` when the refunded amounts reach the order total, otherwise `partially_refunded`, and leaves `updated_at_seconds` alone so a later `orders/updated` wins.

**When it goes wrong**: nothing stored and no ledger row (the platform refused the signature: check the secret); a delivery whose shop header is not a `.myshopify.com` domain is rejected; a shop in state `revoked` is refused.

**Next**: task 2.

## 2. Read the sync status of a shop

**Goal**: see the connection state, counts and events by type for one shop.

1. Open the shop's page in the Console, or call `GET /sync/status?shopDomain=<shop-domain>` (`snippets/illustrative/get-sync-status.ts`, `snippets/illustrative/get-sync-status.sh`).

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

The same call with `curl`:

`snippets/illustrative/get-sync-status.sh`

Illustrative: shows the shape of the call. Replace the placeholders for your project.

```sh
# Illustrative: shows the shape of the call. Replace the placeholders for your project.
# Read the connection and sync state of one shop.
# Needs an operator token with the PROJECT_VIEWER role or higher.
curl -X GET "<gateway-url>/@<project-slug>/extensions/shopify/api/sync/status?shopDomain=<shop-domain>" \
  -H "Authorization: Bearer <operator-token>" \
  -H "Content-Type: application/json"
```

**Check**: `200` with `install_status`, the four counts, `installed_at` and `last_event_at` (epoch seconds) and `per_event_type`, most frequent first.

**When it goes wrong**: `404 not_found` (no row for that shop); `400 invalid_request` (no `shopDomain`).

**Next**: task 3.

## 3. Handle privacy requests

**Goal**: answer Shopify's three privacy webhooks.

1. Subscribe the custom app to `customers/redact`, `shop/redact` and `customers/data_request`. They are processed even for a revoked shop.
2. `customers/redact` deletes the customer's rows (`shopify_customers`, their recorded requests) and sets `customer_id` to `0` and clears `email` on their orders (matched by customer id, by the customer's email, and by the order ids listed in `orders_to_redact`).
3. `shop/redact` deletes every row of the shop in all seven tables, including its ledger and sync row.
4. `customers/data_request` adds a row to `shopify_privacy_requests`. Read it there and prepare the response yourself: the extension exports nothing.

**Check**: the rows are gone, or the request row exists. A privacy webhook names the shop in its body; if the shop header disagrees the delivery is rejected.

**Next**: task 4.

## 4. Stop receiving events for a shop

**Goal**: end intake for a shop.

1. Uninstall the app in Shopify. The `app/uninstalled` delivery sets `install_status` to `revoked`; every later event for that shop is refused.
2. To remove the shop's rows, `shop/redact` (sent by Shopify after uninstall) deletes them.

**Check**: the status page shows `revoked` until `shop/redact` removes the row, after which the route answers `404`.
