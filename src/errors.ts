/**
 * Shopify extension-typed-binding error codes.
 *
 * Per error-code namespace boundary Rule 2: extension-emitted errors use
 * `SHOPIFY_*` prefix; gateway-substrate errors use `K9O_*`.
 *
 */

export const SHOPIFY_ERROR_CODES = {
  API_RATE_LIMITED: "SHOPIFY_API_RATE_LIMITED",
  ORDER_NOT_FOUND: "SHOPIFY_ORDER_NOT_FOUND",
  APP_UNINSTALLED: "SHOPIFY_APP_UNINSTALLED",
  INVENTORY_INSUFFICIENT: "SHOPIFY_INVENTORY_INSUFFICIENT",
  REFUND_REJECTED: "SHOPIFY_REFUND_REJECTED",
  CREDENTIAL_UNAVAILABLE: "SHOPIFY_CREDENTIAL_UNAVAILABLE",
} as const;

export type ShopifyErrorCode =
  (typeof SHOPIFY_ERROR_CODES)[keyof typeof SHOPIFY_ERROR_CODES];

type ShopifyErrorMeta = {
  readonly code: ShopifyErrorCode;
  readonly httpStatus: number;
  readonly trigger: string;
};

export const SHOPIFY_ERROR_META: Record<ShopifyErrorCode, ShopifyErrorMeta> = {
  SHOPIFY_API_RATE_LIMITED: {
    code: "SHOPIFY_API_RATE_LIMITED",
    httpStatus: 503,
    trigger:
      "Shopify API rate-limit hit (40 RPS per shop on REST; cost-budget on GraphQL); Retry-After applies",
  },
  SHOPIFY_ORDER_NOT_FOUND: {
    code: "SHOPIFY_ORDER_NOT_FOUND",
    httpStatus: 404,
    trigger: "Outbound call to order that doesn't exist OR was deleted",
  },
  SHOPIFY_APP_UNINSTALLED: {
    code: "SHOPIFY_APP_UNINSTALLED",
    httpStatus: 410,
    trigger:
      "Shop owner uninstalled the app at Shopify; outbound calls fail; emit reactive-detection",
  },
  SHOPIFY_INVENTORY_INSUFFICIENT: {
    code: "SHOPIFY_INVENTORY_INSUFFICIENT",
    httpStatus: 422,
    trigger:
      "Inventory adjustment would result in negative inventory; Shopify rejects",
  },
  SHOPIFY_REFUND_REJECTED: {
    code: "SHOPIFY_REFUND_REJECTED",
    httpStatus: 422,
    trigger:
      "Refund rejected by Shopify (e.g., refund amount exceeds order amount minus prior refunds)",
  },
  SHOPIFY_CREDENTIAL_UNAVAILABLE: {
    code: "SHOPIFY_CREDENTIAL_UNAVAILABLE",
    httpStatus: 503,
    trigger:
      "No credential sender is wired to this function, or the shopify-admin role is not bound to a shop in the Console; nothing was sent",
  },
};

export class ShopifyError extends Error {
  readonly code: ShopifyErrorCode;
  readonly httpStatus: number;

  constructor(code: ShopifyErrorCode, message?: string) {
    const meta = SHOPIFY_ERROR_META[code];
    super(message ?? meta.trigger);
    this.name = "ShopifyError";
    this.code = code;
    this.httpStatus = meta.httpStatus;
  }
}
