/**
 * k9o-shopify: the one place a Shopify Admin API request leaves this extension.
 *
 * The extension holds no Shopify credential: not a token, not a ciphertext, not a reference. The operator binds a
 * credential to the declared role (`shopify-admin`) and pins it to one shop host (`<shop>.myshopify.com`) in the Console;
 * this function asks the platform to send the request
 * (`POST /@<project>/extensions/shopify/credentials/shopify-admin/send`, grant `egress authenticated_send shopify-admin`),
 * and the platform attaches the token (in `X-Shopify-Access-Token`) and the destination host inside its own boundary.
 * A request therefore carries a path only: the extension names no host and sets no token header.
 *
 * A role has one active binding per install, so one install sends to one shop. Webhooks and the tables are keyed by
 * the full shop domain and are not limited by this.
 *
 * `AuthenticatedSender` mirrors the platform verb. Production wires `credentialsSender` over the SDK's
 * `k9o.credentials.send`. Where no sender is available `refusingSender` refuses without any network I/O.
 */

import type { ExtensionClient } from "@k9o/extension-runtime";
import { ShopifyError } from "./errors.ts";

/** The role the manifest declares and the operator binds. */
export const SHOPIFY_ROLE = "shopify-admin";
export const ADMIN_API_VERSION = "2024-10";
/** Every Admin REST path starts here; the host is the operator's binding, not ours. */
export const ADMIN_PATH_PREFIX = `/admin/api/${ADMIN_API_VERSION}`;

export type SenderRequest = {
  method: string;
  /** Path and query, starting with "/". Never a URL: the destination is the binding's. */
  path: string;
  headers?: Record<string, string>;
  body?: string;
};

export type SenderResponse = {
  status: number;
  headers: Record<string, string>;
  body: string;
};

/** Mirrors the platform verb `authenticated_send(role, request)`. */
export interface AuthenticatedSender {
  send(role: string, request: SenderRequest): Promise<SenderResponse>;
}

/** The platform's `k9o.credentials.send`, as far as this extension needs it. */
export interface CredentialsClient {
  send(
    role: string,
    request: { method: string; path: string; headers?: Record<string, string>; body?: string },
  ): Promise<{ status: number; headers: Record<string, string>; body: Uint8Array }>;
}

export function credentialsSender(credentials: CredentialsClient): AuthenticatedSender {
  return {
    async send(role, request) {
      const res = await credentials.send(role, {
        method: request.method,
        path: request.path,
        ...(request.headers !== undefined ? { headers: request.headers } : {}),
        ...(request.body !== undefined ? { body: request.body } : {}),
      });
      return { status: res.status, headers: res.headers, body: new TextDecoder().decode(res.body) };
    },
  };
}

/** The default where no sender is wired: refuses, makes no request. */
export const refusingSender: AuthenticatedSender = {
  async send() {
    throw new ShopifyError(
      "SHOPIFY_CREDENTIAL_UNAVAILABLE",
      "no credential sender is wired to this function; the operator binds the shopify-admin role to one shop in the Console",
    );
  },
};

/** The sender for a client: the platform's `credentials` namespace when the client has one, else the refusing sender. */
export function senderFor(k9o: ExtensionClient): AuthenticatedSender {
  const credentials = (k9o as unknown as { credentials?: CredentialsClient }).credentials;
  return credentials !== undefined ? credentialsSender(credentials) : refusingSender;
}
