import { useState } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../api/client";
import { fmtDateTime } from "../lib/format";
import { Button, Icon, PageHeader, inputClass } from "../components/ui";
import { useConfirm } from "../components/ConfirmDialog";

type Combo = { name: string; value: string }[];
interface OptionRow {
  listingId: string;
  title: string;
  url: string | null;
  watchOnly: boolean;
  quantityPerOption: boolean;
  combo: Combo;
  optionKey: string;
  label: string;
  parts: { partId: string; quantity: number }[] | null;
  pace: number;
  sold7: number;
  sold30: number;
  surge: boolean;
  etsyQty: number | null;
  current: number | null;
  daysLeft: number | null;
  rule: "buffer" | "capped" | "unmapped" | "digital" | "retired";
  target: number | null;
  why: string;
  limitedBy: string | null;
  suggest: number | null;
}
interface Pool {
  partId: string;
  name: string;
  printMinutes: number;
  weeklyPrintHours: number | null;
  perWeek: number | null;
  onHand: number;
  printingNow: number;
  committed: number;
  room: number | null;
  options: number;
}
interface Report {
  settings: { bufferDays: number; minQty: number; surgeFactor: number; topUpAt: number };
  canEdit: boolean;
  connected: boolean;
  readAt: string | null;
  pools: Pool[];
  bufferParts: { partId: string; name: string }[];
  options: OptionRow[];
  alerts: { sellingOut: number; surges: number; suggestions: number };
  history: { id: string; at: string; title: string; option: string; fromQty: number | null; toQty: number; ok: boolean; error: string | null }[];
}
interface ApplyResult {
  results: { listingId: string; ok: boolean; error?: string }[];
  report: Report;
}

const KEY = ["etsy-stock"];
const card = "rounded-xl border border-neutral-200 bg-white p-4 shadow-sm dark:border-neutral-800 dark:bg-neutral-900";

/** How many of each Etsy listing option to offer: buffer parts keep days of sales listed, capped parts never exceed their weekly print hours. */
export function EtsyStock() {
  const qc = useQueryClient();
  const confirm = useConfirm();
  const { data: r, isLoading } = useQuery({ queryKey: KEY, queryFn: () => api.get<Report>("/etsy-stock"), refetchInterval: 120_000 });
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [showAll, setShowAll] = useState(false);
  const set = (d: Report) => qc.setQueryData(KEY, d);
  const apply = useMutation({
    mutationFn: (body: { listingId?: string; changes?: { combo: Combo; quantity: number }[] }) => api.post<ApplyResult>("/etsy-stock/apply", body),
    onSuccess: (d) => {
      set(d.report);
      qc.invalidateQueries({ queryKey: ["summary"] });
      const bad = d.results.filter((x) => !x.ok);
      setMessage(
        bad.length
          ? { ok: false, text: `${bad.length} listing${bad.length === 1 ? "" : "s"} not updated: ${bad.map((b) => b.error).join(" ")}` }
          : { ok: true, text: d.results.length ? `Updated ${d.results.length} listing${d.results.length === 1 ? "" : "s"} on Etsy.` : "Nothing to change." },
      );
    },
    onError: (e) => setMessage({ ok: false, text: (e as Error).message }),
  });
  const saveSettings = useMutation({ mutationFn: (d: Partial<Report["settings"]>) => api.put<Report>("/etsy-stock/settings", d), onSuccess: set });
  const savePart = useMutation({
    mutationFn: ({ id, ...d }: { id: string; stockRule?: "buffer" | "capped"; weeklyPrintHours?: number | null }) => api.put<Report>(`/etsy-stock/parts/${id}`, d),
    onSuccess: (d) => {
      set(d);
      qc.invalidateQueries({ queryKey: ["parts"] });
    },
  });
  const watch = useMutation({ mutationFn: ({ id, on }: { id: string; on: boolean }) => api.put<Report>(`/etsy-stock/listings/${id}`, { watchOnly: on }), onSuccess: set });
  const hide = useMutation({
    mutationFn: (id: string) => api.put<Report>(`/etsy-stock/listings/${id}`, { hidden: true }),
    onSuccess: (d) => {
      set(d);
      qc.invalidateQueries({ queryKey: ["listing-mappings"] });
    },
  });

  if (isLoading || !r) return <p className="py-16 text-center text-neutral-500">Loading…</p>;
  if (!r.readAt)
    return (
      <div className="space-y-4">
        <PageHeader title="Etsy Stock" />
        <p className={card}>
          No listing quantities yet. They're read from Etsy on the next sync (hourly), or use <Link className="underline" to="/listing-map">Refresh from Etsy</Link> on the Listing Map.
        </p>
      </div>
    );

  const listings = [...new Set(r.options.map((o) => o.listingId))].map((id) => r.options.filter((o) => o.listingId === id));
  const needsLook = (o: OptionRow) =>
    o.suggest != null || o.surge || (o.rule === "retired" && !!o.current) || (o.current != null && o.rule !== "digital" && o.rule !== "retired" && (o.current === 0 || (o.daysLeft != null && o.daysLeft < 3)));
  const shown = showAll ? listings : listings.filter((l) => l.some(needsLook));
  const changesFor = (opts: OptionRow[]) => opts.filter((o) => o.suggest != null).map((o) => ({ combo: o.combo, quantity: o.suggest! }));

  return (
    <div className="space-y-5">
      <PageHeader
        title="Etsy Stock"
        subtitle="How many of each listing option to offer on Etsy. Buffer parts keep a few days of sales listed so a surge can't sell you out; capped parts never list more than their weekly print hours allow, shared across every listing that uses them."
        actions={
          r.alerts.suggestions > 0 && r.canEdit ? (
            <Button
              variant="primary"
              disabled={apply.isPending}
              onClick={async () => {
                if (await confirm({ message: `Set ${r.alerts.suggestions} option quantit${r.alerts.suggestions === 1 ? "y" : "ies"} on Etsy to the suggested numbers?`, confirmLabel: "Update Etsy" }))
                  apply.mutate({});
              }}
            >
              {apply.isPending ? "Updating Etsy…" : `Apply all ${r.alerts.suggestions} suggested`}
            </Button>
          ) : undefined
        }
      />

      {!r.canEdit && (
        <div role="status" className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
          <span>
            <Icon name="alert" className="mr-1 inline h-4 w-4" />
            To change quantities from here, reconnect Etsy once and approve editing listings. Until then you'll see suggestions to set by hand.
          </span>
          <Link to="/etsy" className="font-medium underline">
            Etsy Connection
          </Link>
        </div>
      )}
      {message && (
        <p role="status" className={`rounded-lg border p-2 text-sm ${message.ok ? "border-emerald-200 bg-emerald-50 text-emerald-900" : "border-red-200 bg-red-50 text-red-700"}`}>
          {message.text}
        </p>
      )}

      <section className="grid grid-cols-3 gap-2 sm:gap-3">
        <Stat label="Selling out within 3 days" value={r.alerts.sellingOut} warn={r.alerts.sellingOut > 0} />
        <Stat label="Suggested changes" value={r.alerts.suggestions} warn={r.alerts.suggestions > 0} />
        <Stat label="Surging today" value={r.alerts.surges} warn={r.alerts.surges > 0} />
      </section>

      <section className={card} aria-label="Listings">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="font-semibold">Listings</h2>
          <span className="text-xs text-neutral-500">Quantities read from Etsy {fmtDateTime(r.readAt)}, less sales since.</span>
        </div>
        <label className="mt-1 flex min-h-9 items-center gap-2 text-sm">
          <input type="checkbox" className="h-4 w-4" checked={showAll} onChange={(e) => setShowAll(e.target.checked)} />
          Show every listing ({listings.length})
        </label>
        {shown.length === 0 && <p className="mt-2 text-sm text-neutral-500">Nothing needs a look. Every option has enough listed.</p>}
        <ul className="mt-1 divide-y divide-neutral-100 dark:divide-neutral-800">
          {shown.map((opts) => {
            const l = opts[0];
            const changes = changesFor(opts);
            return (
              <li key={l.listingId} className="py-3">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="font-medium">{l.title}</div>
                    <div className="text-xs text-neutral-500">
                      {l.url ? (
                        <a className="underline" href={l.url} target="_blank" rel="noreferrer">
                          #{l.listingId}
                        </a>
                      ) : (
                        `#${l.listingId}`
                      )}
                      {!l.quantityPerOption && " · one quantity shared by all options"}
                      <label className="ml-2 inline-flex items-center gap-1">
                        <input type="checkbox" checked={l.watchOnly} onChange={(e) => watch.mutate({ id: l.listingId, on: e.target.checked })} />
                        Watch only
                      </label>
                      <button
                        type="button"
                        className="ml-2 underline"
                        aria-label={`Hide ${l.title}`}
                        onClick={async () => {
                          if (await confirm({ message: `Hide "${l.title}" from Etsy Stock and the Listing Map? For one-off or custom listings. You can bring it back from the Listing Map.`, confirmLabel: "Hide" }))
                            hide.mutate(l.listingId);
                        }}
                      >
                        Hide
                      </button>
                    </div>
                  </div>
                  {changes.length > 1 && r.canEdit && (
                    <Button size="sm" disabled={apply.isPending} onClick={() => apply.mutate({ listingId: l.listingId, changes })}>
                      Apply {changes.length} for this listing
                    </Button>
                  )}
                </div>
                <ul className="mt-2 space-y-2">
                  {opts.map((o) => (
                    <OptionLine key={o.optionKey} o={o} canEdit={r.canEdit} busy={apply.isPending} onSet={(q) => apply.mutate({ listingId: o.listingId, changes: [{ combo: o.combo, quantity: q }] })} />
                  ))}
                </ul>
              </li>
            );
          })}
        </ul>
      </section>

      <section className={card} aria-label="Part rules">
        <h2 className="font-semibold">Part rules</h2>
        <p className="mt-0.5 text-sm text-neutral-600 dark:text-neutral-400">
          Capped parts share their weekly print hours across every listing and option that uses them (a combo uses both of its parts). Room = what those hours print in a week + on hand + printing now − already
          promised to open orders.
        </p>
        {/* A list rather than a table, so it fits a phone: name, then the controls, then the numbers. */}
        <ul className="mt-2 divide-y divide-neutral-100 text-sm dark:divide-neutral-800">
          {[...r.pools.map((p) => ({ ...p, capped: true })), ...r.bufferParts.map((p) => ({ ...p, capped: false }) as Partial<Pool> & { partId: string; name: string; capped: boolean })].map((p) => (
            <li key={p.partId} className="py-2">
              <div className="font-medium">{p.name}</div>
              <div className="mt-1 flex flex-wrap items-center gap-2">
                <select
                  aria-label={`Rule for ${p.name}`}
                  className={`${inputClass} !min-h-9 !w-28`}
                  value={p.capped ? "capped" : "buffer"}
                  onChange={(e) => savePart.mutate({ id: p.partId, stockRule: e.target.value as "buffer" | "capped" })}
                >
                  <option value="buffer">Buffer</option>
                  <option value="capped">Capped</option>
                </select>
                {p.capped && (
                  <label className="flex items-center gap-1.5 text-neutral-600 dark:text-neutral-400">
                    <HoursInput pool={p as Pool} onSave={(h) => savePart.mutate({ id: p.partId, weeklyPrintHours: h })} />
                    print h/week
                  </label>
                )}
              </div>
              {p.capped && (
                <div className="mt-1 text-xs text-neutral-500 tabular-nums">
                  {p.perWeek == null ? (
                    "Set weekly print hours to work out a limit."
                  ) : (
                    <>
                      {p.perWeek} units/week · {p.onHand} on hand · {p.committed} promised ·{" "}
                      <span className="font-semibold text-neutral-800 dark:text-neutral-200">room {p.room}</span>
                      {p.options! > 1 && ` shared by ${p.options} options`}
                    </>
                  )}
                </div>
              )}
            </li>
          ))}
        </ul>
      </section>

      <SettingsCard s={r.settings} saving={saveSettings.isPending} onSave={(d) => saveSettings.mutate(d)} />

      {r.history.length > 0 && (
        <section className={card} aria-label="Changes made">
          <h2 className="font-semibold">Changes made on Etsy</h2>
          <ul className="mt-1 divide-y divide-neutral-100 text-sm dark:divide-neutral-800">
            {r.history.map((h) => (
              <li key={h.id} className="flex flex-wrap justify-between gap-2 py-1.5">
                <span className="min-w-0 flex-1">
                  {h.title.slice(0, 50)} · {h.option}: {h.fromQty ?? "?"} → {h.toQty}
                  {!h.ok && <span className="block text-xs text-red-700">Failed: {h.error}</span>}
                </span>
                <span className="text-xs text-neutral-500">{fmtDateTime(h.at)}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

function Stat({ label, value, warn }: { label: string; value: number; warn: boolean }) {
  return (
    <div className="rounded-xl border border-neutral-200 bg-white p-3 shadow-sm dark:border-neutral-800 dark:bg-neutral-900">
      <div className="text-xs text-neutral-600 sm:text-sm dark:text-neutral-400">{label}</div>
      <div className={`text-2xl font-semibold tabular-nums ${warn ? "text-amber-700 dark:text-amber-400" : ""}`}>{value}</div>
    </div>
  );
}

function OptionLine({ o, canEdit, busy, onSet }: { o: OptionRow; canEdit: boolean; busy: boolean; onSet: (q: number) => void }) {
  const [custom, setCustom] = useState("");
  const low = o.current != null && o.rule !== "digital" && o.rule !== "retired" && (o.current === 0 || (o.daysLeft != null && o.daysLeft < 3));
  return (
    <li className="rounded-lg border border-neutral-200 p-2.5 text-sm dark:border-neutral-800">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 flex-1">
          <span className="font-medium">{o.label}</span>
          <span className={`ml-2 rounded-full px-2 py-0.5 text-xs ${o.rule === "capped" ? "bg-indigo-100 text-indigo-800 dark:bg-indigo-950 dark:text-indigo-200" : "bg-neutral-100 text-neutral-700 dark:bg-neutral-800 dark:text-neutral-300"}`}>
            {o.rule === "capped" ? "Capped" : o.rule === "buffer" ? "Buffer" : o.rule === "digital" ? "Digital" : o.rule === "retired" ? "Inactive part" : "Unmapped"}
          </span>
          {o.surge && <span className="ml-1 rounded-full bg-amber-100 px-2 py-0.5 text-xs text-amber-800">Surge today</span>}
        </div>
        <div className="text-right tabular-nums">
          <span className={low ? "font-semibold text-amber-700 dark:text-amber-400" : "font-semibold"}>{o.current ?? "?"}</span>
          <span className="text-neutral-500"> on Etsy</span>
          {o.target != null && <span className="text-neutral-500"> · target {o.target}</span>}
        </div>
      </div>
      <div className="mt-0.5 text-xs text-neutral-500">
        {o.pace > 0 ? `${o.pace}/day (${o.sold7} this week, ${o.sold30} in 30 days)` : "No sales in 30 days"}
        {o.daysLeft != null && ` · about ${o.daysLeft} day${o.daysLeft === 1 ? "" : "s"} left`}
        {o.current != null && o.etsyQty != null && o.current !== o.etsyQty && ` · ${o.etsyQty - o.current} sold since last read`}
      </div>
      <div className="mt-0.5 text-xs text-neutral-500">{o.why}</div>
      {o.rule !== "digital" && o.rule !== "unmapped" && (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          {o.suggest != null &&
            (canEdit ? (
              <Button size="sm" variant="primary" disabled={busy} onClick={() => onSet(o.suggest!)} aria-label={`Set ${o.title} ${o.label} to ${o.suggest}`}>
                Set to {o.suggest}
              </Button>
            ) : (
              <span className="text-xs font-medium text-amber-800 dark:text-amber-300">Set it to {o.suggest} on Etsy</span>
            ))}
          {canEdit && (
            <form
              className="flex items-center gap-1"
              onSubmit={(e) => {
                e.preventDefault();
                const n = Math.round(Number(custom));
                if (custom !== "" && n >= 0 && n <= 999) {
                  onSet(n);
                  setCustom("");
                }
              }}
            >
              <input
                type="number"
                min="0"
                max="999"
                inputMode="numeric"
                aria-label={`Quantity for ${o.title} ${o.label}`}
                placeholder="Other"
                value={custom}
                onChange={(e) => setCustom(e.target.value)}
                className={`${inputClass} !min-h-9 !w-24`}
              />
              <Button size="sm" type="submit" disabled={busy || custom === ""}>
                Set
              </Button>
            </form>
          )}
        </div>
      )}
    </li>
  );
}

function HoursInput({ pool, onSave }: { pool: Pool; onSave: (h: number | null) => void }) {
  const [v, setV] = useState(pool.weeklyPrintHours == null ? "" : String(pool.weeklyPrintHours));
  return (
    <input
      type="number"
      min="0"
      step="0.5"
      inputMode="decimal"
      aria-label={`Weekly print hours for ${pool.name}`}
      className={`${inputClass} !min-h-9 !w-20 ${pool.weeklyPrintHours == null ? "border-amber-400" : ""}`}
      value={v}
      placeholder="Set"
      onChange={(e) => setV(e.target.value)}
      onBlur={() => {
        const n = v === "" ? null : Number(v);
        if (n !== pool.weeklyPrintHours && (n == null || n > 0)) onSave(n);
      }}
    />
  );
}

function SettingsCard({ s, saving, onSave }: { s: Report["settings"]; saving: boolean; onSave: (d: Partial<Report["settings"]>) => void }) {
  const [days, setDays] = useState(String(s.bufferDays));
  const [min, setMin] = useState(String(s.minQty));
  const [surge, setSurge] = useState(String(s.surgeFactor));
  const [topUp, setTopUp] = useState(String(Math.round(s.topUpAt * 100)));
  return (
    <section className={card} aria-label="Buffer settings">
      <h2 className="font-semibold">Buffer settings</h2>
      <form
        className="mt-2 grid grid-cols-2 gap-3 sm:grid-cols-4"
        onSubmit={(e) => {
          e.preventDefault();
          onSave({ bufferDays: Math.round(Number(days)), minQty: Math.round(Number(min)), surgeFactor: Number(surge), topUpAt: Number(topUp) / 100 });
        }}
      >
        <label className="text-sm">
          Days of sales listed
          <input className={inputClass} type="number" min="1" max="90" value={days} onChange={(e) => setDays(e.target.value)} />
        </label>
        <label className="text-sm">
          Never fewer than
          <input className={inputClass} type="number" min="0" max="999" value={min} onChange={(e) => setMin(e.target.value)} />
        </label>
        <label className="text-sm">
          Surge pace ×
          <input className={inputClass} type="number" min="1" max="5" step="0.1" value={surge} onChange={(e) => setSurge(e.target.value)} />
        </label>
        <label className="text-sm">
          Top up below %
          <input className={inputClass} type="number" min="10" max="100" value={topUp} onChange={(e) => setTopUp(e.target.value)} />
        </label>
        <div className="col-span-2 sm:col-span-4">
          <Button type="submit" size="sm" disabled={saving}>
            Save
          </Button>
        </div>
      </form>
      <p className="mt-2 text-xs text-neutral-500">
        Buffer target = the faster of this week's and this month's pace × surge factor × days, never below the minimum. Suggested once an option falls under the top-up share, or hits 0.
      </p>
    </section>
  );
}
