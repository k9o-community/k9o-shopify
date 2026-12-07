/**
 * Packaged sandbox function for k9o-shopify (R18 signed function image).
 *
 * Serves two frame kinds: the Console's BFF route (`GET /sync/status`) and `context.kind === "webhook"` for the declared
 * `webhook_ingress` path `/shopify`. The gateway verifies `X-Shopify-Hmac-Sha256` before it enqueues the frame;
 * this function holds no secret and verifies nothing. Any normal return acknowledges; a throw is retried from the
 * gateway outbox, which `ingestDelivery` is built for.
 *
 * The registry below is built from an inert boot context and does no I/O. The plugin token is minted per dispatch and
 * arrives on the frame, so each call builds its own client from `ctx.client`.
 */
import { createExtensionClient, startInvokeServer } from "@k9o/extension-runtime";
import { registerBff } from "../src/bff.ts";
import { ingestDelivery } from "../src/ingest.ts";

const EXTENSION_SLUG = "shopify";

const registry = createExtensionClient({
  context: { pluginToken: "boot-inert", baseUrl: "http://127.0.0.1:0", projectId: "boot", projectSlug: "boot" },
});

registry.webhookIngress.handle("/shopify", async (delivery, ctx) => {
  const k9o = createExtensionClient({
    context: { ...ctx.client, extensionSlug: ctx.client.extensionSlug ?? EXTENSION_SLUG },
  });
  return ingestDelivery(
    {
      deliveryId: delivery.deliveryId,
      body: delivery.body,
      json: delivery.json,
      ...(delivery.receivedAt !== undefined ? { receivedAt: delivery.receivedAt } : {}),
      headers: delivery.headers,
    },
    k9o.tables,
  );
});

registerBff(registry.bff, EXTENSION_SLUG);

startInvokeServer(registry.functions, {
  bff: registry.bff,
  hooks: registry.hooks,
  webhookIngress: registry.webhookIngress,
});
