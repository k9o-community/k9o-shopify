/**
 * k9o-shopify — post-install historical backfill.
 *
 * Implements `sync-backfill-tick` trigger. Uses Shopify Admin REST
 * `since_id` cursor pagination over orders/products/customers. Respects
 * `backfill_max_records_per_shop` feature flag. Advances `shopify_sync_state`
 * cursor per shop.
 */

import type { ExtensionClient } from "@k9o/extension-runtime";
import { ShopifyError, type ShopifyErrorCode } from "./errors.ts";
import { emitAudit } from "./audit.ts";
import type { ShopContext } from "./outbound.ts";
import { ADMIN_PATH_PREFIX, SHOPIFY_ROLE, senderFor } from "./transport.ts";

const PAGE_SIZE = 250;

export type BackfillEntity = "orders" | "products" | "customers";

export type BackfillRequest = {
  ctx: ShopContext;
  entity: BackfillEntity;
  maxRecords: number;
  sinceId?: number;
};

export type BackfillResult = {
  entity: BackfillEntity;
  fetched: number;
  lastSeenId: number;
  exhausted: boolean;
};

async function safeEmitBackfillFailed(
  k9o: ExtensionClient,
  req: BackfillRequest,
  status: number,
  code: ShopifyErrorCode,
): Promise<void> {
  await emitAudit(k9o, "extension.shopify.sync.backfill_failed", {
    shop_domain: req.ctx.shopDomain,
    entity: req.entity,
    status,
    code,
  }).catch(() => {});
}

export async function backfillEntity(
  req: BackfillRequest,
  k9o: ExtensionClient,
): Promise<BackfillResult> {
  let cursor = req.sinceId ?? 0;
  let fetched = 0;
  let exhausted = false;
  let lastSeenId = cursor;

  await emitAudit(k9o, "extension.shopify.sync.backfill_started", {
    shop_domain: req.ctx.shopDomain,
    entity: req.entity,
    since_id: cursor,
    max_records: req.maxRecords,
  }).catch(() => {});

  while (fetched < req.maxRecords) {
    const path = `${req.entity}.json?limit=${PAGE_SIZE}&since_id=${cursor}&order=id+asc`;
    const response = await senderFor(k9o).send(SHOPIFY_ROLE, {
      method: "GET",
      path: `${ADMIN_PATH_PREFIX}/${path}`,
      headers: { Accept: "application/json" },
    });

    if (response.status === 401) {
      await safeEmitBackfillFailed(k9o, req, 401, "SHOPIFY_APP_UNINSTALLED");
      throw new ShopifyError("SHOPIFY_APP_UNINSTALLED", `backfill ${req.entity} 401`);
    }
    if (response.status === 429) {
      await safeEmitBackfillFailed(k9o, req, 429, "SHOPIFY_API_RATE_LIMITED");
      throw new ShopifyError("SHOPIFY_API_RATE_LIMITED", `backfill ${req.entity} 429`);
    }
    if (response.status < 200 || response.status >= 300) {
      await safeEmitBackfillFailed(k9o, req, response.status, "SHOPIFY_API_RATE_LIMITED");
      throw new ShopifyError(
        "SHOPIFY_API_RATE_LIMITED",
        `backfill ${req.entity} HTTP ${response.status}`,
      );
    }

    let body: Record<string, unknown> = {};
    try {
      body = JSON.parse(response.body) as Record<string, unknown>;
    } catch {
      // an empty or non-JSON page ends the backfill as exhausted
    }
    const rows = (body[req.entity] as Array<Record<string, unknown>> | undefined) ?? [];

    if (rows.length === 0) {
      exhausted = true;
      break;
    }

    for (const row of rows) {
      const id = Number(row["id"] ?? 0);
      if (id > lastSeenId) lastSeenId = id;
    }

    fetched += rows.length;
    cursor = lastSeenId;

    if (rows.length < PAGE_SIZE) {
      exhausted = true;
      break;
    }
  }

  await emitAudit(k9o, "extension.shopify.sync.backfill_completed", {
    shop_domain: req.ctx.shopDomain,
    entity: req.entity,
    fetched,
    last_seen_id: lastSeenId,
    exhausted,
  }).catch(() => {});

  return { entity: req.entity, fetched, lastSeenId, exhausted };
}
