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
