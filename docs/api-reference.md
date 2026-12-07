# Shopify API reference

Every route, table and error of Shopify. For orientation, see the [README](README.md).

The extension declares two routes: the webhook path `/shopify` and `GET /sync/status`. The platform mounts the routes at `/api` followed directly by the path. The curl examples call `<gateway-url>/@<project-slug>/extensions/shopify/api<path>` with `Authorization: Bearer <operator-token>`. The webhook URL is the one the Console shows. The OpenAPI file lists the same two paths.

An error answer from the status route is `{ "code", "message" }`.

## Contents

1. [Functions](#1-functions)
2. [Routes and webhooks](#2-routes-and-webhooks)
3. [Tables](#3-tables)
4. [Schedules](#4-schedules)
5. [Settings](#5-settings)
6. [Events the extension writes](#6-events-the-extension-writes)
7. [Errors](#7-errors)

## 1. Functions

One function, `host`, runs in the sandbox on the Bun runtime. It serves the status route and the webhook path. It holds no secret and keeps no state between calls.

## 2. Routes and webhooks

### `GET /sync/status`

Handle method: `sync.status`

Returns the connection and sync state of one shop, built from this extension's own tables. It makes no Shopify call.

| | |
|---|---|
| Called by | operator, the Console shop page |
| Needs | operator token, `PROJECT_VIEWER` or higher |
| Idempotent | yes |
| Limits | each count is exact up to 10,000 rows (10 pages of 1,000) |

**Input** (query)

| Field | Type | Required | Default | Notes |
|---|---|---|---|---|
| `shopDomain` | string | yes | | The full shop domain. Surrounding spaces are trimmed. |

**Output** (`200`)

| Field | Type | Notes |
|---|---|---|
| `shop` | string | The shop domain. |
| `install_status` | string | `active`, or `revoked` after `app/uninstalled`. |
| `installed_at` | integer | Epoch seconds, when the shop's sync row was created. Omitted if unknown. |
| `last_event_at` | integer | Epoch seconds of the last stored event. Omitted if unknown. |
| `order_count`, `product_count`, `customer_count`, `inventory_item_count` | integer | Rows for the shop. |
| `per_event_type` | array of object | `{ event_type, events_received, last_event_at? }`, most received first. |

**Errors**

| Code | Status | When | What to do |
|---|---|---|---|
| `invalid_request` | 400 | `shopDomain` is missing or blank. | Pass it. |
| `not_found` | 404 | The shop has no sync row. | Wait for the first verified webhook. |

**Example**: SDK form `snippets/illustrative/get-sync-status.ts`, then curl form `snippets/illustrative/get-sync-status.sh`.

### `POST /shopify` (webhook)

Handle method: `webhooks.receive`

Receives Shopify deliveries. The gateway verifies `X-Shopify-Hmac-Sha256` (base64 HMAC-SHA256 of the raw body, keyed with the secret you enter in the Console) before the function runs. A failed check never reaches it.

| | |
|---|---|
| Called by | Shopify |
| Needs | a valid signature; headers `X-Shopify-Topic` and `X-Shopify-Shop-Domain` |
| Idempotent | yes (key: the gateway's delivery id, a hash of the path and signed body) |
| Limits | none set by the extension |

Any normal return acknowledges the delivery; a failure is retried by the gateway. The function returns one of these results, none of which is an error status:

| Result | When |
|---|---|
| `applied` | The event was stored. |
| `duplicate` | The delivery id is already in the ledger. |
| `redacted` | `customers/redact` or `shop/redact` was applied. |
| `recorded` | `customers/data_request` was recorded. |
| `refused` | The shop is `revoked` (reason: the app was uninstalled). |
| `rejected` | The body is not a JSON object; the shop domain is missing or not `<name>.myshopify.com`; a privacy topic has no `shop_domain` in its body, or its header disagrees with the body; `customers/redact` has no customer id. |

Topics stored: `orders/create`, `orders/updated`, `orders/paid`, `orders/cancelled`, `orders/fulfilled` (orders); `products/create`, `products/update`, `products/delete`; `customers/create`, `customers/update`, `customers/delete`; `inventory_levels/update`; `refunds/create` (updates the order's `financial_status`); `app/uninstalled` (sets `revoked`); and the privacy topics. A delete topic removes the row. Any other topic is written to the ledger as `unknown` and changes no entity row.

A row is inserted when absent and overwritten only when the event's `updated_at` is newer than the stored one. The ledger row is written last, so a retry after a partial failure re-applies the idempotent writes.

## 3. Tables

Seven tables in your project, written by the extension. The status route reads them; the schema grants `_self` read, write and schema.

| Table | Columns | Key |
|---|---|---|
| `shopify_events` | `webhook_id` (delivery id), `event_type`, `shop_domain`, `received_at` | `webhook_id`; indexes by shop and time, by type and time |
| `shopify_orders` | `shop`, `order_id` bigint, `name`, `customer_id` bigint (`0` after redact), `email` (lower-cased, null when none or after redact), `financial_status`, `fulfillment_status`, `total_price` text, `currency`, `created_at_seconds`, `updated_at_seconds`, `last_event_at` | `shop`, `order_id` |
| `shopify_products` | `shop`, `product_id`, `title`, `vendor`, `product_type`, `status`, `created_at_seconds`, `updated_at_seconds`, `last_event_at` | `shop`, `product_id` |
| `shopify_customers` | `shop`, `customer_id`, `email` (lower-cased, null when Shopify returns none), `orders_count`, `state`, `updated_at_seconds`, `last_event_at` | `shop`, `customer_id` |
| `shopify_inventory` | `shop`, `inventory_item_id`, `location_id`, `available`, `last_event_id`, `updated_at_seconds`, `last_event_at`; `variant_id` exists and is not written (default `0`) | `shop`, `inventory_item_id`, `location_id` |
| `shopify_sync_state` | `shop`, `scope` (empty), `last_webhook_id`, `last_event_received`, `installed_at`, `install_status` (`active` or `revoked`) | `shop` |
| `shopify_privacy_requests` | `request_id` (delivery id), `shop`, `kind`, `customer_id`, `email`, `shopify_request_id`, `received_at` | `request_id` |

Retention: rows stay until Shopify's `customers/redact` or `shop/redact`, or a delete topic, removes them. The extension has no retention window.

## 4. Schedules

None. The extension declares no cron and no background step.

## 5. Settings

None. The manifest declares no settings and no feature flags.

## 6. Events the extension writes

It writes no audit events and triggers no workflow. The only records it writes are the table rows above.

## 7. Errors

The status route's codes are `invalid_request` (400) and `not_found` (404), above. The gateway answers `K9O_UNAUTHORIZED` and `K9O_FORBIDDEN` before a request reaches the extension. The error codes in `src/errors.ts` (`SHOPIFY_API_RATE_LIMITED`, `SHOPIFY_ORDER_NOT_FOUND`, `SHOPIFY_APP_UNINSTALLED`, `SHOPIFY_INVENTORY_INSUFFICIENT`, `SHOPIFY_REFUND_REJECTED`, `SHOPIFY_CREDENTIAL_UNAVAILABLE`) belong to Admin API actions the extension does not perform; no route returns them.
