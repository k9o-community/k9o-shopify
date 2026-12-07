/**
 * k9o-shopify — per-shop sync-state read.
 *
 * Stack-SDK call shape:
 *   const state = await shopify.sync.state({ shopDomain });
 *
 * Reads from extension-owned `shopify_sync_state` table via k9o.tables.query.
 * Returns the typed SyncStateRow or null if the shop has no sync record.
 *
 * Composition: "Per-shop sync state observability" + the output
 * contract row spec for `shopify_sync_state`.
 */

import type { ExtensionClient } from "@k9o/extension-runtime";

export type SyncStateReadRequest = {
  shopDomain: string;
};

export type SyncStateRow = {
  shop: string;
  scope: string;
  lastWebhookId: string | null;
  lastEventReceived: string | null;
  installedAt: string | null;
  installStatus: "active" | "revoked";
};

export const sync = {
  /**
   * Read per-shop sync state from shopify_sync_state extension-owned table.
   * Returns null if no row exists for the shop.
   */
  async state(
    req: SyncStateReadRequest,
    k9o: ExtensionClient,
  ): Promise<SyncStateRow | null> {
    const result = await k9o.tables.query(
      "shopify_sync_state",
      { shop: req.shopDomain },
      { limit: 1 },
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      shop: String(row["shop"] ?? ""),
      scope: String(row["scope"] ?? ""),
      lastWebhookId:
        row["last_webhook_id"] == null ? null : String(row["last_webhook_id"]),
      lastEventReceived:
        row["last_event_received"] == null
          ? null
          : String(row["last_event_received"]),
      installedAt:
        row["installed_at"] == null ? null : String(row["installed_at"]),
      installStatus:
        String(row["install_status"] ?? "active") === "revoked"
          ? "revoked"
          : "active",
    };
  },
};
