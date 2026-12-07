/**
 * shopify: Console UI, served as an iframe from the extension's static bundle (`iframe/console/index.html`).
 *
 * One view, chosen from the `route` the Console sends in its host context (the tail after /extensions/<slug>/):
 *   shops/:shop_domain/state       -> ConnectionAndSync (Architect + Scout)
 * Connecting, reconnecting and disconnecting Shopify (the OAuth flow) belong to the Console, not to this page;
 * the page only shows the state of the connection and of the sync, read-only.
 *
 * The look is the Console's (src/ui: tokens, Pill, Panel, Stat, EmptyState). Calls to this extension's API go
 * through the Console (`host.api`), which makes them as the operator; the iframe holds no token.
 */

import { useCallback, useEffect, useState, type FC } from "react";
import { ApiError, type Host } from "./ui/host.ts";
import { Button, EmptyState, Loading, Notice, PageHeader, Panel, Pill, Stat } from "./ui/kit.tsx";

export type ConsoleRouteProps = {
  host: Host;
  params: Record<string, string>;
};

type ConsoleRouteMap = Record<string, FC<ConsoleRouteProps>>;

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

// ---------------------------------------------------------------------------
// Connection and sync
// ---------------------------------------------------------------------------

type PerEventTypeState = { event_type: string; events_received: number; last_event_at?: number };

type SyncStateData = {
  shop: string;
  install_status: "active" | "revoked";
  installed_at?: number;
  last_event_at?: number;
  order_count: number;
  product_count: number;
  customer_count: number;
  inventory_item_count: number;
  per_event_type: PerEventTypeState[];
};

type DashState =
  | { status: "loading" }
  | { status: "loaded"; data: SyncStateData }
  | { status: "empty" }
  | { status: "error"; message: string };

/** A 404 means the shop has no sync recorded yet (an empty state, not a failure); anything else is an error. */
export function _stateForLoadError(e: unknown): DashState {
  if (e instanceof ApiError && e.status === 404) return { status: "empty" };
  return { status: "error", message: errorText(e) };
}

export function _fmtEpoch(ts?: number): string {
  if (!ts) return "—";
  return new Date(ts * 1000).toLocaleString();
}

/** True when no shop is selected: the page must make no API call and show the empty state. */
export function _needsSelection(id: string | undefined): boolean {
  return !id || id.trim() === "";
}

const num = (n: number): string => n.toLocaleString();

const ConnectionAndSync: FC<ConsoleRouteProps> = ({ host, params }) => {
  const shopDomain = params["shop_domain"] ?? "";
  const [dash, setDash] = useState<DashState>({ status: "loading" });

  const load = useCallback(async () => {
    if (_needsSelection(shopDomain)) return;
    setDash({ status: "loading" });
    try {
      const r = await host.api<SyncStateData>("GET", `/sync/status?shopDomain=${encodeURIComponent(shopDomain)}`);
      setDash({ status: "loaded", data: r.data });
    } catch (e) {
      setDash(_stateForLoadError(e));
    }
  }, [host, shopDomain]);

  useEffect(() => {
    void load();
  }, [load]);

  return <ConnectionView shopDomain={shopDomain} dash={dash} onRefresh={load} />;
};

export const ConnectionView: FC<{ shopDomain: string; dash: DashState; onRefresh: () => void }> = ({ shopDomain, dash, onRefresh }) => {
  if (_needsSelection(shopDomain)) {
    return (
      <main className="k9o-page">
        <PageHeader title="Connection and sync" />
        <EmptyState title="No shop selected" description="Open one from the Console to see its connection and sync state." />
      </main>
    );
  }

  const d = dash.status === "loaded" ? dash.data : null;

  return (
    <main className="k9o-page">
      <PageHeader
        title="Connection and sync"
        sub={<>Shop <code>{shopDomain}</code></>}
        actions={<Button variant="secondary" loading={dash.status === "loading"} onClick={onRefresh}>Refresh</Button>}
      />

      {dash.status === "error" && (
        <Notice variant="danger" title="Couldn't load the sync state">{dash.message}</Notice>
      )}
      {dash.status === "loading" && <Loading>Loading sync state…</Loading>}
      {dash.status === "empty" && (
        <EmptyState title="No sync recorded yet" description="This shop has not synced yet." />
      )}

      {d && (
        <>
          {d.install_status === "revoked" && (
            <Notice variant="warning" title="Connection revoked">
              The app was uninstalled in Shopify or its access was revoked. Reconnect it from the Console to resume sync.
            </Notice>
          )}

          <div className="k9o-row">
            <Pill variant={d.install_status === "active" ? "success" : "danger"}>
              {d.install_status === "active" ? "Connected" : "Revoked"}
            </Pill>
          </div>

          <div className="k9o-stats">
            <Stat label="Orders" value={num(d.order_count)} />
            <Stat label="Catalog items" value={num(d.product_count)} />
            <Stat label="Customers" value={num(d.customer_count)} />
            <Stat label="Inventory items" value={num(d.inventory_item_count)} />
          </div>

          <div className="k9o-stats">
            <Stat text label="Shop" value={<code>{d.shop}</code>} />
            <Stat text label="Connected" value={_fmtEpoch(d.installed_at)} />
            <Stat text label="Last event received" value={_fmtEpoch(d.last_event_at)} />
          </div>

          <Panel title="Events by type" description="Events received from Shopify since the connection was made." flush>
            {d.per_event_type.length === 0 ? (
              <EmptyState title="No events yet" description="Events appear here once Shopify sends the first one." />
            ) : (
              <table className="k9o-table">
                <thead>
                  <tr>
                    <th scope="col">Event type</th>
                    <th scope="col" className="k9o-num">Events</th>
                    <th scope="col">Last event</th>
                  </tr>
                </thead>
                <tbody>
                  {d.per_event_type.map((r) => (
                    <tr key={r.event_type}>
                      <td className="k9o-primary"><code>{r.event_type}</code></td>
                      <td className="k9o-num">{num(r.events_received)}</td>
                      <td className="k9o-meta">{_fmtEpoch(r.last_event_at)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Panel>
        </>
      )}
    </main>
  );
};

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

export const CONSOLE_ROUTES_MAP: ConsoleRouteMap = {
  "/extensions-admin/shopify/shops/:shop_domain/state": ConnectionAndSync,
};

export type ResolvedRoute = { view: "state"; params: Record<string, string> };

const STATE_ROUTE = /^shops\/([^/]+)\/state$/;

/**
 * Picks the view from the host's route string (leading and trailing slashes ignored). The only page this iframe serves
 * is the connection and sync state; an empty or unknown route shows it too (with no shop), because the Console owns the install flow.
 */
export function resolveRoute(route: string | undefined): ResolvedRoute {
  const clean = (route ?? "").replace(/^\/+|\/+$/g, "");
  const m = STATE_ROUTE.exec(clean);
  if (m) {
    try {
      return { view: "state", params: { shop_domain: decodeURIComponent(m[1] ?? "") } };
    } catch {
      /* malformed escape: fall through to the default */
    }
  }
  return { view: "state", params: {} };
}

export { ConnectionAndSync };
export type { SyncStateData, PerEventTypeState, DashState };
