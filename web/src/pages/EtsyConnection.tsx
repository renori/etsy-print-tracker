import { useState } from "react";
import { useEtsyStatus, useEtsySyncNow } from "../api/resources";

import { btn, inputClass } from "../components/ui";
import { fmtDateTime } from "../lib/format";
export function EtsyConnection() {
  const { data, isLoading } = useEtsyStatus();
  const { mutate: syncNow, isPending, data: syncResult, error } = useEtsySyncNow();
  const params = new URLSearchParams(window.location.search);
  const justConnected = params.has("connected");
  const connectError = params.get("error");
  const missing = data?.missingPermissions ?? [];

  return (
    <div className="max-w-lg">
      <h1 className="mb-4 text-2xl font-semibold tracking-tight">Etsy Connection</h1>
      {connectError && (
        <p role="alert" className="mb-3 rounded-lg border border-red-200 bg-red-50 p-2.5 text-sm text-red-800 dark:border-red-900 dark:bg-red-950/40 dark:text-red-200">
          {connectError}
        </p>
      )}
      {justConnected && data?.connected && (
        <p role="status" className="mb-3 rounded-lg border border-emerald-200 bg-emerald-50 p-2.5 text-sm text-emerald-900 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-200">
          Etsy is connected{missing.length ? "" : " with every permission the tracker uses"}.
        </p>
      )}

      {isLoading ? (
        <p className="text-neutral-400">Checking…</p>
      ) : data?.connected ? (
        <div className="rounded border border-emerald-200 bg-emerald-50 p-4 dark:border-emerald-800 dark:bg-emerald-950/30">
          <p className="font-medium text-emerald-700 dark:text-emerald-300">Connected</p>
          <p className="mt-1 text-sm text-neutral-600 dark:text-neutral-400">
            New orders, bought labels (tracking) and ledger entries sync automatically every 15 minutes.
          </p>
          <button
            onClick={() => syncNow()}
            disabled={isPending}
            className="mt-3 rounded bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
          >
            {isPending ? "Syncing…" : "Sync now"}
          </button>
          {syncResult != null && <p role="status" className="mt-2 text-sm text-emerald-700 dark:text-emerald-400">{syncResult.message}</p>}
          {error && <p className="mt-2 text-sm text-red-600">{(error as Error).message}</p>}
          <Reconnect missing={missing} redirectHost={data.redirectHost ?? null} />
          {data.lastSync && (
            <div className={`mt-3 rounded-lg border p-2.5 text-sm ${data.lastSync.ok ? "border-emerald-200 text-neutral-700 dark:border-emerald-800 dark:text-neutral-300" : "border-red-200 bg-red-50 text-red-800 dark:border-red-900 dark:bg-red-950/40 dark:text-red-200"}`}>
              <div>
                Last {data.lastSync.trigger === "scheduled" ? "automatic" : "manual"} sync {fmtDateTime(data.lastSync.at)}: {data.lastSync.ok ? "worked" : "failed"}
              </div>
              {!data.lastSync.ok && <div className="mt-0.5">{data.lastSync.error}</div>}
              {!data.lastSync.ok && data.lastSync.lastOkAt && <div className="mt-0.5 text-xs">Last successful sync: {fmtDateTime(data.lastSync.lastOkAt)}</div>}
              {data.lastSync.usage?.remainingToday != null && (
                <div className="mt-1 text-xs text-neutral-500">
                  Etsy API allowance: {data.lastSync.usage.remainingToday.toLocaleString()}
                  {data.lastSync.usage.limitPerDay ? ` of ${data.lastSync.usage.limitPerDay.toLocaleString()}` : ""} requests left in the last 24 h
                  {data.lastSync.usage.rateLimitedAt && ` · last rate-limited ${fmtDateTime(data.lastSync.usage.rateLimitedAt)}`}
                </div>
              )}
            </div>
          )}
        </div>
      ) : (
        <div className="rounded border border-amber-200 bg-amber-50 p-4 dark:border-amber-800 dark:bg-amber-950/30">
          <p className="font-medium text-amber-700 dark:text-amber-300">Not connected</p>
          <p className="mt-1 text-sm text-neutral-600 dark:text-neutral-400">
            Set <code>ETSY_API_KEYSTRING</code>, <code>ETSY_SHOP_ID</code> and <code>ETSY_REDIRECT_URI</code> in the server's
            environment, then connect your shop.
          </p>
          <a href="/api/etsy/connect" className={btn("primary", "md", "mt-3")}>
            Connect Etsy Shop
          </a>
          <FinishHere redirectHost={data?.redirectHost ?? null} />
        </div>
      )}
    </div>
  );
}

const PERMISSION_NAMES: Record<string, string> = {
  listings_w: "change listing quantities (Etsy Stock)",
  shops_w: "change processing times",
  listings_r: "read listings",
  transactions_r: "read orders",
  shops_r: "read shop details",
};

/** Reconnecting asks Etsy for every permission again; the existing data stays. */
function Reconnect({ missing, redirectHost }: { missing: string[]; redirectHost: string | null }) {
  return (
    <div className={`mt-4 rounded-lg border p-3 text-sm ${missing.length ? "border-amber-300 bg-amber-50 dark:border-amber-800 dark:bg-amber-950/30" : "border-neutral-200 dark:border-neutral-800"}`}>
      {missing.length > 0 ? (
        <p className="font-medium text-amber-900 dark:text-amber-200">Reconnect to let the tracker {missing.map((m) => PERMISSION_NAMES[m] ?? m).join(" and ")}.</p>
      ) : (
        <p className="text-neutral-600 dark:text-neutral-400">Reconnect if Etsy stops answering or you change Etsy accounts.</p>
      )}
      <p className="mt-1 text-neutral-600 dark:text-neutral-400">Your orders and history stay as they are; this only renews the tracker's permission.</p>
      <a href="/api/etsy/connect" className={btn(missing.length ? "primary" : "secondary", "md", "mt-2")}>
        Reconnect Etsy
      </a>
      <FinishHere redirectHost={redirectHost} />
    </div>
  );
}

/**
 * After approving, Etsy sends the browser to the redirect address (e.g.
 * localhost:9999), which only loads on the NAS. Pasting that address here
 * finishes the connection from whatever device you're on.
 */
function FinishHere({ redirectHost }: { redirectHost: string | null }) {
  const [url, setUrl] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const onThisHost = redirectHost === window.location.host;
  if (onThisHost) return null;
  return (
    <form
      className="mt-3 space-y-1.5"
      onSubmit={(e) => {
        e.preventDefault();
        try {
          const u = new URL(url.trim());
          const code = u.searchParams.get("code");
          const state = u.searchParams.get("state");
          if (!code || !state) throw new Error();
          window.location.href = `/api/etsy/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`;
        } catch {
          setErr("That address doesn't have Etsy's code in it. Copy the whole address from the page Etsy sent you to.");
        }
      }}
    >
      <label htmlFor="etsy-return" className="block text-neutral-600 dark:text-neutral-400">
        After you approve on Etsy, it opens a page at <code>{redirectHost ?? "localhost"}</code> that won't load on this device. Copy that page's whole address and paste it here:
      </label>
      <input id="etsy-return" className={inputClass} placeholder={`http://${redirectHost ?? "localhost:9999"}/api/etsy/callback?code=…`} value={url} onChange={(e) => setUrl(e.target.value)} />
      {err && <p className="text-red-700 dark:text-red-400">{err}</p>}
      <button type="submit" className={btn("secondary", "md")} disabled={!url.trim()}>
        Finish connecting
      </button>
    </form>
  );
}
