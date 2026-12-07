# Illustrative: shows the shape of the call. Replace the placeholders for your project.
# Read the connection and sync state of one shop.
# Needs an operator token with the PROJECT_VIEWER role or higher.
curl -X GET "<gateway-url>/@<project-slug>/extensions/shopify/api/sync/status?shopDomain=<shop-domain>" \
  -H "Authorization: Bearer <operator-token>" \
  -H "Content-Type: application/json"
