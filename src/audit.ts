/**
 * k9o-shopify — audit-event emission.
 *
 * Wraps k9o.audit.emit(...) with typed event-builders for the 11 audit events
 * defined here. Per audit-vs-telemetry discipline: per-event
 * entity materialisation is NOT audited (covered by documents.write substrate);
 * inventory-level updates are NOT audited (very high volume on busy stores).
 *
 * Event taxonomy:
 *   extension.shopify.install.completed / install.removed
 *   extension.shopify.webhook.signature_valid / signature_invalid
 *   extension.shopify.outbound_api.proposed / applied / rejected / failed
 *   extension.shopify.order.paid / fulfilled / cancelled / refunded
 *   extension.shopify.app_uninstalled
 *   extension.shopify.sync.backfill_started / backfill_completed / backfill_failed
 */

import type { ExtensionClient } from "@k9o/extension-runtime";

export type ShopifyAuditEvent =
  | "extension.shopify.install.completed"
  | "extension.shopify.install.removed"
  | "extension.shopify.webhook.signature_valid"
  | "extension.shopify.webhook.signature_invalid"
  | "extension.shopify.outbound_api.proposed"
  | "extension.shopify.outbound_api.applied"
  | "extension.shopify.outbound_api.rejected"
  | "extension.shopify.outbound_api.failed"
  | "extension.shopify.order.paid"
  | "extension.shopify.order.fulfilled"
  | "extension.shopify.order.cancelled"
  | "extension.shopify.order.refunded"
  | "extension.shopify.app_uninstalled"
  | "extension.shopify.sync.backfill_started"
  | "extension.shopify.sync.backfill_completed"
  | "extension.shopify.sync.backfill_failed";

export async function emitAudit(
  k9o: ExtensionClient,
  eventType: ShopifyAuditEvent,
  payload: Record<string, unknown>,
): Promise<void> {
  await k9o.audit.emit(eventType, payload);
}

/** Map orders/* event topics to derived high-value audit events. */
export function deriveOrderAuditEvent(
  topic: string,
): ShopifyAuditEvent | null {
  switch (topic) {
    case "orders/paid":
      return "extension.shopify.order.paid";
    case "orders/fulfilled":
      return "extension.shopify.order.fulfilled";
    case "orders/cancelled":
      return "extension.shopify.order.cancelled";
    default:
      return null;
  }
}
