/**
 * k9o-shopify — outbound Admin API module.
 *
 * Typed bindings following the Stack-SDK call shape. Every call goes through the platform's authenticated send for the
 * `shopify-admin` role (src/transport.ts): the extension names a path under `/admin/api/<version>/` and nothing else.
 * The platform attaches the token and the bound shop's host. Errors surface as ShopifyError with the SHOPIFY_* code
 * from src/errors.ts.
 *
 * Error mapping:
 *   429 → SHOPIFY_API_RATE_LIMITED   (Retry-After respected by caller)
 *   404 (order)         → SHOPIFY_ORDER_NOT_FOUND
 *   401 (token revoked) → SHOPIFY_APP_UNINSTALLED
 *   422 (inventory)     → SHOPIFY_INVENTORY_INSUFFICIENT
 *   422 (refund)        → SHOPIFY_REFUND_REJECTED
 *   422 (other)         → ShopifyError thrown with closest 422 code by context
 */

import type { ExtensionClient } from "@k9o/extension-runtime";
import { ShopifyError, type ShopifyErrorCode } from "./errors.ts";
import { emitAudit } from "./audit.ts";
import { ADMIN_PATH_PREFIX, SHOPIFY_ROLE, senderFor } from "./transport.ts";

export type McThresholds = {
  /** Refund USD-equivalent above which MC-gating fires. 0 = always gate; -1 = never gate */
  refundAmountDollars: number;
  /** Per-shop inventory-adjustment rate per hour above which MC-gating fires. -1 = never gate */
  inventoryAdjustmentsPerHour: number;
};

export type McPendingResult = {
  pending: true;
  pendingId: string;
  estimatedResolutionAt: string | null;
};

export type McDeniedResult = {
  ok: false;
  reason: "mc_denied";
};

export type McResult<T> = OutboundResponse<T> | McPendingResult | McDeniedResult;

export function shouldGateRefund(
  amountStr: string,
  thresholds: McThresholds,
): boolean {
  if (thresholds.refundAmountDollars === -1) return false;
  if (thresholds.refundAmountDollars === 0) return true;
  const amt = parseFloat(amountStr);
  return Number.isFinite(amt) && amt >= thresholds.refundAmountDollars;
}

export function shouldGateInventory(
  recentAdjustmentsThisHour: number,
  thresholds: McThresholds,
): boolean {
  if (thresholds.inventoryAdjustmentsPerHour === -1) return false;
  return recentAdjustmentsThisHour >= thresholds.inventoryAdjustmentsPerHour;
}


/** The shop the caller means, as the full myshopify.com domain. Used to label audit events; the destination is the role's binding. */
export type ShopContext = {
  shopDomain: string;
};

export type OrderCreateLineItem = {
  variantId: string | number;
  quantity: number;
  price?: string;
};

export type OrderCreateRequest = {
  shopDomain: string;
  lineItems: OrderCreateLineItem[];
  customer?: { email?: string; firstName?: string; lastName?: string };
  financialStatus?: "pending" | "paid" | "partially_paid" | "refunded" | "voided" | "partially_refunded";
  tags?: string[];
  note?: string;
};

export type OrderFulfillRequest = {
  shopDomain: string;
  orderId: number;
  trackingNumber?: string;
  trackingCompany?: string;
  notifyCustomer?: boolean;
};

export type OrderRefundRequest = {
  shopDomain: string;
  orderId: number;
  amount: string;
  currency?: string;
  reason?: string;
};

export type OrderCancelRequest = {
  shopDomain: string;
  orderId: number;
  reason?: "customer" | "fraud" | "inventory" | "declined" | "other";
};

export type ProductCreateRequest = {
  shopDomain: string;
  title: string;
  vendor?: string;
  productType?: string;
  status?: "active" | "draft" | "archived";
};

export type ProductUpdateRequest = {
  shopDomain: string;
  productId: number;
  patch: Record<string, unknown>;
};

export type ProductDeleteRequest = {
  shopDomain: string;
  productId: number;
};

export type CustomerCreateRequest = {
  shopDomain: string;
  email: string;
  firstName?: string;
  lastName?: string;
};

export type CustomerUpdateRequest = {
  shopDomain: string;
  customerId: number;
  patch: Record<string, unknown>;
};

export type InventoryAdjustRequest = {
  shopDomain: string;
  inventoryItemId: number;
  locationId: number;
  availableAdjustment: number;
};

export type DiscountCreateRequest = {
  shopDomain: string;
  code: string;
  valueType: "percentage" | "fixed_amount";
  value: string;
  startsAt?: string;
  endsAt?: string;
};

export type OutboundResponse<T = Record<string, unknown>> = {
  ok: true;
  status: number;
  body: T;
};

function adminPath(path: string): string {
  const clean = path.startsWith("/") ? path.slice(1) : path;
  return `${ADMIN_PATH_PREFIX}/${clean}`;
}

async function safeEmitFailed(
  k9o: ExtensionClient,
  ctx: ShopContext,
  path: string,
  status: number,
  code: ShopifyErrorCode,
): Promise<void> {
  await emitAudit(k9o, "extension.shopify.outbound_api.failed", {
    shop_domain: ctx.shopDomain,
    path,
    status,
    code,
  }).catch(() => {});
}

async function adminFetch<T = Record<string, unknown>>(
  ctx: ShopContext,
  method: "GET" | "POST" | "PUT" | "DELETE",
  path: string,
  body: Record<string, unknown> | null,
  contextCode: ShopifyErrorCode,
  k9o: ExtensionClient,
): Promise<OutboundResponse<T>> {
  const response = await senderFor(k9o).send(SHOPIFY_ROLE, {
    method,
    path: adminPath(path),
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    ...(body !== null ? { body: JSON.stringify(body) } : {}),
  });

  if (response.status >= 200 && response.status < 300) {
    let json = {} as T;
    try {
      json = JSON.parse(response.body) as T;
    } catch {
      // an empty or non-JSON success body is an empty object
    }
    return { ok: true, status: response.status, body: json };
  }

  const text = response.body === "" ? "(unreadable)" : response.body;
  let code: ShopifyErrorCode;
  let message: string;
  if (response.status === 401) {
    code = "SHOPIFY_APP_UNINSTALLED";
    message = `401 token revoked: ${text}`;
  } else if (response.status === 404 && contextCode === "SHOPIFY_ORDER_NOT_FOUND") {
    code = "SHOPIFY_ORDER_NOT_FOUND";
    message = text;
  } else if (response.status === 429) {
    code = "SHOPIFY_API_RATE_LIMITED";
    message = `429: ${text}`;
  } else if (response.status === 422) {
    code = contextCode;
    message = `422: ${text}`;
  } else {
    code = "SHOPIFY_API_RATE_LIMITED";
    message = `Admin API HTTP ${response.status}: ${text}`;
  }
  await safeEmitFailed(k9o, ctx, path, response.status, code);
  throw new ShopifyError(code, message);
}

export const outbound = {
  orders: {
    /**
     * Create an order programmatically (rare; orders usually flow inbound).
     * The Stack-SDK example shape.
     */
    create(req: OrderCreateRequest, ctx: ShopContext, k9o: ExtensionClient) {
      return adminFetch(
        ctx,
        "POST",
        `orders.json`,
        {
          order: {
            line_items: req.lineItems.map((li) => ({
              variant_id: li.variantId,
              quantity: li.quantity,
              price: li.price,
            })),
            customer: req.customer
              ? { email: req.customer.email, first_name: req.customer.firstName, last_name: req.customer.lastName }
              : undefined,
            financial_status: req.financialStatus,
            tags: req.tags?.join(", "),
            note: req.note,
          },
        },
        "SHOPIFY_API_RATE_LIMITED",
        k9o,
      );
    },
    fulfill(req: OrderFulfillRequest, ctx: ShopContext, k9o: ExtensionClient) {
      return adminFetch(
        ctx,
        "POST",
        `orders/${req.orderId}/fulfillments.json`,
        {
          fulfillment: {
            tracking_number: req.trackingNumber,
            tracking_company: req.trackingCompany,
            notify_customer: req.notifyCustomer ?? false,
          },
        },
        "SHOPIFY_ORDER_NOT_FOUND",
        k9o,
      );
    },
    refund(req: OrderRefundRequest, ctx: ShopContext, k9o: ExtensionClient) {
      return adminFetch(
        ctx,
        "POST",
        `orders/${req.orderId}/refunds.json`,
        {
          refund: {
            note: req.reason,
            transactions: [{ amount: req.amount, kind: "refund", currency: req.currency }],
          },
        },
        "SHOPIFY_REFUND_REJECTED",
        k9o,
      );
    },
    /**
     * MC-gated refund
     * mc_outbound_threshold_refund_amount_dollars.
     * Returns synchronous OutboundResponse on allow, McPendingResult on
     * policy pending, McDeniedResult on rejection.
     */
    async refundWithMc(
      req: OrderRefundRequest,
      ctx: ShopContext,
      thresholds: McThresholds,
      k9o: ExtensionClient,
    ): Promise<McResult<Record<string, unknown>>> {
      await emitAudit(k9o, "extension.shopify.outbound_api.proposed", {
        op: "orders.refund",
        shop_domain: req.shopDomain,
        order_id: req.orderId,
        amount: req.amount,
      });
      if (shouldGateRefund(req.amount, thresholds)) {
        const result = await k9o.policy.evaluate("shopify.refund", {
          shopDomain: req.shopDomain,
          orderId: req.orderId,
          amount: req.amount,
          currency: req.currency,
          reason: req.reason,
        });
        if (result.pending) {
          return {
            pending: true,
            pendingId: result.pendingId,
            estimatedResolutionAt: result.estimatedResolutionAt,
          };
        }
        if (!result.allowed) {
          await emitAudit(k9o, "extension.shopify.outbound_api.rejected", {
            op: "orders.refund",
            shop_domain: req.shopDomain,
            order_id: req.orderId,
            amount: req.amount,
          });
          return { ok: false, reason: "mc_denied" };
        }
      }
      const response = await outbound.orders.refund(req, ctx, k9o);
      await emitAudit(k9o, "extension.shopify.outbound_api.applied", {
        op: "orders.refund",
        shop_domain: req.shopDomain,
        order_id: req.orderId,
        amount: req.amount,
      });
      return response;
    },
    cancel(req: OrderCancelRequest, ctx: ShopContext, k9o: ExtensionClient) {
      return adminFetch(
        ctx,
        "POST",
        `orders/${req.orderId}/cancel.json`,
        { reason: req.reason ?? "other" },
        "SHOPIFY_ORDER_NOT_FOUND",
        k9o,
      );
    },
  },
  products: {
    create(req: ProductCreateRequest, ctx: ShopContext, k9o: ExtensionClient) {
      return adminFetch(
        ctx,
        "POST",
        `products.json`,
        { product: { title: req.title, vendor: req.vendor, product_type: req.productType, status: req.status } },
        "SHOPIFY_API_RATE_LIMITED",
        k9o,
      );
    },
    update(req: ProductUpdateRequest, ctx: ShopContext, k9o: ExtensionClient) {
      return adminFetch(
        ctx,
        "PUT",
        `products/${req.productId}.json`,
        { product: req.patch },
        "SHOPIFY_API_RATE_LIMITED",
        k9o,
      );
    },
    delete(req: ProductDeleteRequest, ctx: ShopContext, k9o: ExtensionClient) {
      return adminFetch(
        ctx,
        "DELETE",
        `products/${req.productId}.json`,
        null,
        "SHOPIFY_API_RATE_LIMITED",
        k9o,
      );
    },
  },
  customers: {
    create(req: CustomerCreateRequest, ctx: ShopContext, k9o: ExtensionClient) {
      return adminFetch(
        ctx,
        "POST",
        `customers.json`,
        { customer: { email: req.email, first_name: req.firstName, last_name: req.lastName } },
        "SHOPIFY_API_RATE_LIMITED",
        k9o,
      );
    },
    update(req: CustomerUpdateRequest, ctx: ShopContext, k9o: ExtensionClient) {
      return adminFetch(
        ctx,
        "PUT",
        `customers/${req.customerId}.json`,
        { customer: req.patch },
        "SHOPIFY_API_RATE_LIMITED",
        k9o,
      );
    },
  },
  inventory: {
    adjust(req: InventoryAdjustRequest, ctx: ShopContext, k9o: ExtensionClient) {
      return adminFetch(
        ctx,
        "POST",
        `inventory_levels/adjust.json`,
        {
          location_id: req.locationId,
          inventory_item_id: req.inventoryItemId,
          available_adjustment: req.availableAdjustment,
        },
        "SHOPIFY_INVENTORY_INSUFFICIENT",
        k9o,
      );
    },
    /**
     * MC-gated inventory adjust
     * mc_outbound_threshold_inventory_adjustments_per_hour.
     * Caller passes recent-hour-count from sync-state; returns synchronous
     * OutboundResponse on allow, McPendingResult on policy pending,
     * McDeniedResult on rejection.
     */
    async adjustWithMc(
      req: InventoryAdjustRequest,
      ctx: ShopContext,
      thresholds: McThresholds,
      recentAdjustmentsThisHour: number,
      k9o: ExtensionClient,
    ): Promise<McResult<Record<string, unknown>>> {
      await emitAudit(k9o, "extension.shopify.outbound_api.proposed", {
        op: "inventory.adjust",
        shop_domain: req.shopDomain,
        inventory_item_id: req.inventoryItemId,
        available_adjustment: req.availableAdjustment,
      });
      if (shouldGateInventory(recentAdjustmentsThisHour, thresholds)) {
        const result = await k9o.policy.evaluate("shopify.inventory_adjust", {
          shopDomain: req.shopDomain,
          inventoryItemId: req.inventoryItemId,
          locationId: req.locationId,
          availableAdjustment: req.availableAdjustment,
          recentAdjustmentsThisHour,
        });
        if (result.pending) {
          return {
            pending: true,
            pendingId: result.pendingId,
            estimatedResolutionAt: result.estimatedResolutionAt,
          };
        }
        if (!result.allowed) {
          await emitAudit(k9o, "extension.shopify.outbound_api.rejected", {
            op: "inventory.adjust",
            shop_domain: req.shopDomain,
            inventory_item_id: req.inventoryItemId,
          });
          return { ok: false, reason: "mc_denied" };
        }
      }
      const response = await outbound.inventory.adjust(req, ctx, k9o);
      await emitAudit(k9o, "extension.shopify.outbound_api.applied", {
        op: "inventory.adjust",
        shop_domain: req.shopDomain,
        inventory_item_id: req.inventoryItemId,
        available_adjustment: req.availableAdjustment,
      });
      return response;
    },
  },
  discounts: {
    create(req: DiscountCreateRequest, ctx: ShopContext, k9o: ExtensionClient) {
      return adminFetch(
        ctx,
        "POST",
        `price_rules.json`,
        {
          price_rule: {
            title: req.code,
            value_type: req.valueType,
            value: req.value,
            starts_at: req.startsAt,
            ends_at: req.endsAt,
            target_type: "line_item",
            target_selection: "all",
            allocation_method: "across",
            customer_selection: "all",
          },
        },
        "SHOPIFY_API_RATE_LIMITED",
        k9o,
      );
    },
  },
};
