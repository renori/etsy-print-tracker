import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../api/client";
import { fmtDateTime } from "../lib/format";
import { Button, PageHeader, inputClass } from "../components/ui";

interface Profile {
  readiness_state_id: number;
  readiness_state?: string;
  min_processing_days?: number;
  max_processing_days?: number;
  processing_days_display_label?: string;
  listings: number;
}
interface Settings {
  enabled: boolean;
  automatic: boolean;
  profileId: string | null;
  normalMin: number;
  normalMax: number;
  busyMin: number;
  busyMax: number;
  busyAt: number;
  normalAt: number;
  lookahead: number;
}
export interface ProcessingReport {
  connected: boolean;
  settings: Settings;
  profiles: Profile[];
  profilesError: string | null;
  profile: Profile | null;
  evaluation: {
    fullness: number;
    committed: number;
    capacity: number;
    dropOffs: { label: string; items: number; cap: number }[];
    want: "busy" | "normal" | null;
    current: string | null;
    target: string | null;
    needed: boolean;
    reason: string;
  };
  history: { id: string; at: string; fromLabel: string | null; toLabel: string; reason: string; automatic: boolean; ok: boolean; error: string | null }[];
}

const days = (min?: number, max?: number) => (min == null ? "?" : min === max ? `${min} day${min === 1 ? "" : "s"}` : `${min}–${max} days`);

/** "Apply" banner for suggest mode, reused on Active Orders. */
export function ProcessingSuggestion({ r, compact = false }: { r: ProcessingReport; compact?: boolean }) {
  const qc = useQueryClient();
  const apply = useMutation({
    mutationFn: (state: "busy" | "normal") => api.post<ProcessingReport>("/processing/apply", { state }),
    onSuccess: (d) => qc.setQueryData(["processing"], d),
  });
  const e = r.evaluation;
  if (!r.settings.enabled || r.settings.automatic || !e.needed || !e.want) return null;
  return (
    <div className={`rounded-xl border p-3.5 text-sm ${e.want === "busy" ? "border-amber-200 bg-amber-50 text-amber-950 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-100" : "border-emerald-200 bg-emerald-50 text-emerald-950 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-100"} ${compact ? "mb-4" : ""}`}>
      <div className="font-semibold">{e.want === "busy" ? "Slow down new orders?" : "Room again: speed back up?"}</div>
      <p className="mt-0.5">
        The {e.reason}. Switch processing time from <b>{e.current}</b> to <b>{e.target}</b>
        {r.profile ? ` on your "${r.profile.processing_days_display_label ?? days(r.profile.min_processing_days, r.profile.max_processing_days)}" profile (${r.profile.listings} listings)` : ""}?
      </p>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <Button size="sm" variant="primary" disabled={apply.isPending} onClick={() => apply.mutate(e.want!)}>
          {apply.isPending ? "Updating Etsy…" : `Switch to ${e.target}`}
        </Button>
        {apply.error && <span className="text-red-700">{(apply.error as Error).message}</span>}
      </div>
    </div>
  );
}

export function ProcessingTime() {
  const qc = useQueryClient();
  const { data: r, isLoading, refetch, isFetching } = useQuery({ queryKey: ["processing"], queryFn: () => api.get<ProcessingReport>("/processing") });
  const save = useMutation({ mutationFn: (d: Partial<Settings>) => api.put<ProcessingReport>("/processing/settings", d), onSuccess: (d) => qc.setQueryData(["processing"], d) });
  const apply = useMutation({ mutationFn: (state: "busy" | "normal") => api.post<ProcessingReport>("/processing/apply", { state }), onSuccess: (d) => qc.setQueryData(["processing"], d) });
  const [draft, setDraft] = useState<Partial<Settings>>({});

  if (isLoading || !r) return <p className="py-16 text-center text-neutral-500">Checking Etsy…</p>;
  const s = { ...r.settings, ...draft };
  const num = (k: keyof Settings, label: string, min: number, max: number, suffix = "") => (
    <label className="inline-flex items-center gap-1.5 text-sm">
      <span className="sr-only">{label}</span>
      <input
        type="number"
        min={min}
        max={max}
        inputMode="numeric"
        aria-label={label}
        value={String(s[k])}
        onChange={(e) => setDraft({ ...draft, [k]: Math.round(Number(e.target.value)) })}
        className={`${inputClass} !w-16 text-center tabular-nums`}
      />
      {suffix}
    </label>
  );
  const e = r.evaluation;

  return (
    <div className="max-w-3xl space-y-5">
      <PageHeader
        title="Processing Time"
        subtitle="Keep each drop-off near your cap: when the next drop-offs fill up, lengthen the “ships in” days on an Etsy processing profile, and shorten them again when there's room. Only that profile's days change; listings, prices and stock are never touched."
      />

      {!r.connected && <p className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">Connect Etsy first (Etsy Connection page).</p>}
      {r.profilesError && (
        <p className="rounded-xl border border-red-200 bg-red-50 p-3 text-sm text-red-800">
          Couldn't read your processing profiles: {r.profilesError}
        </p>
      )}

      <ProcessingSuggestion r={r} />

      <section className="rounded-xl border border-neutral-200 bg-white p-4 shadow-sm dark:border-neutral-800 dark:bg-neutral-900">
        <h2 className="font-semibold">Right now</h2>
        <p className="mt-1 text-sm">
          Next {e.dropOffs.length} drop-off{e.dropOffs.length === 1 ? "" : "s"}: {e.dropOffs.map((d) => `${d.label} ${d.items}/${d.cap}`).join(" · ") || "none planned (set drop-off days on Active Orders → Shipment)"}
          {" "}→ <b>{e.fullness}% full</b>.
        </p>
        <p className="text-sm text-neutral-600 dark:text-neutral-400">
          Processing time now: <b>{e.current ?? "pick a profile below"}</b>
          {e.want && ` · calls for ${e.target}`}
          {!e.want && " · no change needed"}
        </p>
        <div className="mt-3 flex flex-wrap gap-2">
          <Button size="sm" disabled={!r.settings.profileId || apply.isPending} onClick={() => apply.mutate("busy")}>
            Switch to busy ({days(r.settings.busyMin, r.settings.busyMax)}) now
          </Button>
          <Button size="sm" disabled={!r.settings.profileId || apply.isPending} onClick={() => apply.mutate("normal")}>
            Switch to normal ({days(r.settings.normalMin, r.settings.normalMax)}) now
          </Button>
          <Button size="sm" variant="ghost" icon="refresh" disabled={isFetching} onClick={() => api.get<ProcessingReport>("/processing?fresh=1").then((d) => qc.setQueryData(["processing"], d)).catch(() => refetch())}>
            Refresh from Etsy
          </Button>
        </div>
        {apply.error && <p className="mt-2 text-sm text-red-700">{(apply.error as Error).message}</p>}
      </section>

      <section className="space-y-4 rounded-xl border border-neutral-200 bg-white p-4 shadow-sm dark:border-neutral-800 dark:bg-neutral-900">
        <h2 className="font-semibold">Settings</h2>
        <label className="block text-sm">
          <span className="font-medium">Processing profile to adjust</span>
          <select value={s.profileId ?? ""} onChange={(ev) => setDraft({ ...draft, profileId: ev.target.value || null })} className={`${inputClass} mt-1`}>
            <option value="">Choose…</option>
            {r.profiles.map((p) => (
              <option key={p.readiness_state_id} value={String(p.readiness_state_id)}>
                {p.processing_days_display_label ?? days(p.min_processing_days, p.max_processing_days)} · {p.readiness_state === "ready_to_ship" ? "ready to ship" : "made to order"} · {p.listings} active listing{p.listings === 1 ? "" : "s"}
              </option>
            ))}
          </select>
          <span className="mt-0.5 block text-xs text-neutral-500">Every listing on this profile follows its processing time. Usually the one most of your listings use.</span>
        </label>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-sm">
          <span className="w-full font-medium sm:w-40">Normal processing</span>
          <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
            {num("normalMin", "Normal minimum days", 1, 10)}–{num("normalMax", "Normal maximum days", 1, 10, "days")}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-sm">
          <span className="w-full font-medium sm:w-40">Busy processing</span>
          <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
            {num("busyMin", "Busy minimum days", 1, 10)}–{num("busyMax", "Busy maximum days", 1, 10, "days")}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-2 text-sm">
          <span>Go busy when the next</span>
          {num("lookahead", "Drop-offs to look at", 1, 6)}
          <span>drop-offs are at least</span>
          {num("busyAt", "Busy at percent", 10, 200, "% full;")}
          <span>back to normal at or below</span>
          {num("normalAt", "Normal at percent", 0, 190, "%.")}
        </div>
        <div className="space-y-2 border-t border-neutral-100 pt-3 text-sm dark:border-neutral-800">
          <label className="flex items-start gap-2">
            <input type="checkbox" checked={s.enabled} onChange={(ev) => setDraft({ ...draft, enabled: ev.target.checked })} className="mt-1" />
            <span>
              <b>Turn on</b>: watch the drop-offs and suggest a switch (a banner here and on Active Orders, with an Apply button).
            </span>
          </label>
          <label className="flex items-start gap-2">
            <input type="checkbox" checked={s.automatic} disabled={!s.enabled} onChange={(ev) => setDraft({ ...draft, automatic: ev.target.checked })} className="mt-1" />
            <span>
              <b>Switch automatically</b> on the next Etsy sync instead of asking. Every change is listed below.
            </span>
          </label>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="primary" disabled={save.isPending || Object.keys(draft).length === 0} onClick={() => save.mutate(draft, { onSuccess: () => setDraft({}) })}>
            {save.isPending ? "Saving…" : "Save settings"}
          </Button>
          {save.error && <span className="text-sm text-red-700">{(save.error as Error).message}</span>}
        </div>
        <p className="text-xs text-neutral-500">
          Changing a processing profile needs extra Etsy permission: if Etsy refuses, reconnect on the Etsy Connection page and approve it. Etsy allows 1–10 days per
          setting, and two profiles can't have exactly the same days.
        </p>
      </section>

      {r.history.length > 0 && (
        <section className="rounded-xl border border-neutral-200 bg-white p-4 shadow-sm dark:border-neutral-800 dark:bg-neutral-900">
          <h2 className="font-semibold">Changes</h2>
          <ul className="mt-2 space-y-1.5 text-sm">
            {r.history.map((h) => (
              <li key={h.id} className={h.ok ? "" : "text-red-700 dark:text-red-400"}>
                <span className="text-neutral-500">{fmtDateTime(h.at)}</span> · {h.fromLabel ?? "?"} → {h.toLabel} · {h.automatic ? "automatic" : "by hand"}
                {h.ok ? "" : ` · failed: ${h.error}`}
                <div className="text-xs text-neutral-500">{h.reason}</div>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
