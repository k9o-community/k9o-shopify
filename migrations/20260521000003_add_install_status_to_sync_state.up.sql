-- shopify_sync_state needs install_status column to
-- persist the active|revoked state set by app/uninstalled webhook handler
-- (app-uninstall handling and the sync.state read shape).

ALTER TABLE shopify_sync_state
  ADD COLUMN install_status TEXT NOT NULL DEFAULT 'active'
  CHECK (install_status IN ('active', 'revoked'));
