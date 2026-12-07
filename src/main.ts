/**
 * k9o-shopify — event helpers.
 *
 * The extension holds no install state and no credential. A webhook is verified by the platform gateway and persisted
 * by `ingestDelivery` (src/ingest.ts); calls to Shopify go through the platform's authenticated send for the
 * `shopify-admin` role (src/transport.ts, src/outbound.ts, src/backfill.ts). The OAuth consent and code exchange are the
 * platform's, so no client secret and no access token pass through this code.
 */

import {
  normaliseWebhook,
  extractOrderRow,
  extractProductRow,
  extractCustomerRow,
  extractInventoryRow,
  extractRefundRow,
  type NormalisedEvent,
} from "./webhook.ts";

// Re-exported for tests
export { normaliseWebhook };

export type DerivedOrderUpdate = {
  shop: string;
  orderId: number;
  financialStatusOverride: "refunded" | "partially_refunded";
};

/**
 * deriveOrderUpdateFromRefund — compute the order back-update from a refund event.
 *
 * Lifecycle-state-derivation: `refunds/create` should flip the parent
 * order's `financial_status`. Whole-amount refunds → "refunded"; partial → "partially_refunded".
 *
 * Returns null for non-refund events. Returns null if the parent orderId is 0
 * (refund detached from order — defensive guard).
 */
function deriveOrderUpdateFromRefund(
  event: NormalisedEvent,
): DerivedOrderUpdate | null {
  if (event.eventType !== "refunds/create") return null;
  if (event.orderId === 0) return null;

  const p = event.payload;
  const refundAmount = parseFloat(refundTotalFromTransactions(p));
  const orderTotal = parseFloat(String(p["order_total_price"] ?? "0"));

  const isWholeRefund =
    refundAmount > 0 && orderTotal > 0 && refundAmount >= orderTotal;

  return {
    shop: event.shopDomain,
    orderId: event.orderId,
    financialStatusOverride: isWholeRefund ? "refunded" : "partially_refunded",
  };
}

function refundTotalFromTransactions(payload: Record<string, unknown>): string {
  const transactions = Array.isArray(payload["transactions"])
    ? (payload["transactions"] as Array<Record<string, unknown>>)
    : [];
  if (transactions.length === 0) return "0";
  let sum = 0;
  for (const t of transactions) {
    const amt = parseFloat(String(t["amount"] ?? "0"));
    if (Number.isFinite(amt)) sum += amt;
  }
  return sum.toFixed(2);
}

/**
 * processEvent — extract entity rows for a normalised event.
 *
 * Returns the raw-event row plus sparse entity rows; only the entity matching
 * the event topic is populated. `derivedOrderUpdate` is non-null when a
 * `refunds/create` event implies an order-row financial_status back-update
 * (lifecycle-state derivation).
 */
export function processEvent(event: NormalisedEvent): {
  rawRow: NormalisedEvent;
  orderRow: ReturnType<typeof extractOrderRow>;
  productRow: ReturnType<typeof extractProductRow>;
  customerRow: ReturnType<typeof extractCustomerRow>;
  inventoryRow: ReturnType<typeof extractInventoryRow>;
  refundRow: ReturnType<typeof extractRefundRow>;
  derivedOrderUpdate: DerivedOrderUpdate | null;
} {
  return {
    rawRow: event,
    orderRow: extractOrderRow(event),
    productRow: extractProductRow(event),
    customerRow: extractCustomerRow(event),
    inventoryRow: extractInventoryRow(event),
    refundRow: extractRefundRow(event),
    derivedOrderUpdate: deriveOrderUpdateFromRefund(event),
  };
}
