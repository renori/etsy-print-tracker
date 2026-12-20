import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../api/client";
import { fmtDateTime, fmtHours, fmtMoney } from "../lib/format";
import { Button, PageHeader, inputClass } from "../components/ui";
import { partsApi, plateRecipesApi, printersApi } from "../api/resources";
import { LogPrintModal } from "./Dashboard";

interface Row {
  partId: string;
  name: string;
  ratePerDay: number;
  rate7: number;
  rate30: number;
  trend: "up" | "down" | "steady";
  spare: number;
  daysOfCover: number | null;
  recommended: number;
  suggest: number;
  printMinutes: number;
  printAhead: boolean;
  status: "short" | "low" | "ok" | "overstocked";
}
interface Report {
  coverDays: number;
  lookbackDays: number;
  closures: { from: string; to: string; days: number }[];
  normalOrdersPerDay: number;
  rows: Row[];
  printerLoad: { printer: string; queuedHours: number; idleFrom: string | null }[];
  totals: { spareValueNow: number; suggestedUnits: number; suggestedValue: number; suggestedHours: number };
}

const per = (n: number) => (n === 0 ? "0" : n < 0.1 ? "<0.1" : n.toFixed(1));
const shortDate = (iso: string) => new Date(`${iso}T12:00:00`).toLocaleDateString(undefined, { month: "short", day: "numeric" });
const why = (r: Row) =>
  r.spare < 0
    ? `open orders need ${-r.spare} more than you have`
    : r.daysOfCover != null
      ? `${r.spare} spare ≈ ${r.daysOfCover} day${r.daysOfCover === 1 ? "" : "s"} of sales`
      : `${r.spare} spare`;

/** Suggestions for idle printers: which parts will run out soonest. Nothing here is queued or enforced. */
export function WhatToPrint() {
  const qc = useQueryClient();
  const { data: r, isLoading } = useQuery({ queryKey: ["forecast"], queryFn: () => api.get<Report>("/forecast") });
  const saveCover = useMutation({ mutationFn: (coverDays: number) => api.put<Report>("/forecast/settings", { coverDays }), onSuccess: (d) => qc.setQueryData(["forecast"], d) });
  const [cover, setCover] = useState("");
  const [showAll, setShowAll] = useState(false);
  const [showHidden, setShowHidden] = useState(false);
  /** Parts the plate is built around ([] = blank, null = closed). */
  const [starting, setStarting] = useState<string[] | null>(null);
  const { data: recipes } = plateRecipesApi.useList();
  const { data: parts } = partsApi.useList();
  const { data: printers } = printersApi.useList();
  const setPrintAhead = useMutation({
    mutationFn: ({ id, on }: { id: string; on: boolean }) => api.put(`/parts/${id}`, { printAhead: on }),
    onSuccess: () => {
      for (const k of ["forecast", "parts"]) qc.invalidateQueries({ queryKey: [k] });
    },
  });
  useEffect(() => {
    if (r) setCover(String(r.coverDays));
  }, [r?.coverDays]); // eslint-disable-line react-hooks/exhaustive-deps

  if (isLoading || !r) return <p className="py-16 text-center text-neutral-500">Working it out…</p>;
  const suggestions = r.rows.filter((x) => x.suggest > 0);
  const hidden = r.rows.filter((x) => !x.printAhead);
  const rest = r.rows.filter((x) => x.suggest === 0 && x.printAhead);

  return (
    <div className="space-y-5">
      <PageHeader
        title="What to Print"
        subtitle="Ideas for when a printer would otherwise sit idle: the parts that will run out soonest at your normal pace. Just suggestions; print what makes sense."
      />

      <section className="grid gap-3 sm:grid-cols-2 md:grid-cols-3">
        {r.printerLoad.map((p) => (
          <div key={p.printer} className="rounded-xl border border-neutral-200 bg-white p-4 shadow-sm dark:border-neutral-800 dark:bg-neutral-900">
            <div className="font-semibold">{p.printer}</div>
            <div className="mt-0.5 text-sm text-neutral-600 dark:text-neutral-400">
              {p.idleFrom ? `Queue done ${fmtDateTime(p.idleFrom)} (${p.queuedHours} h left)` : "Idle now"}
            </div>
          </div>
        ))}
      </section>

      <section className="rounded-xl border border-neutral-200 bg-white p-4 shadow-sm dark:border-neutral-800 dark:bg-neutral-900">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="font-semibold">Worth printing next</h2>
          {suggestions.length > 0 && (
            <span className="text-sm text-neutral-500">
              {r.totals.suggestedUnits} items · ≈ {fmtHours(r.totals.suggestedHours * 60)} of printing · {fmtMoney(r.totals.suggestedValue)} in parts
            </span>
          )}
        </div>
        <div className="mt-2 flex flex-wrap gap-2">
          <Button size="sm" icon="plus" onClick={() => setStarting([])}>
            Start a print
          </Button>
          {suggestions.length > 1 && (
            <Button size="sm" onClick={() => setStarting(["*"])}>
              Fill a plate with suggestions
            </Button>
          )}
        </div>
        {suggestions.length === 0 ? (
          <p className="mt-2 text-sm text-neutral-500">Nothing pressing: every part has about {r.coverDays} days of sales or more ready to pack.</p>
        ) : (
          <ol className="mt-2 divide-y divide-neutral-100 dark:divide-neutral-800">
            {suggestions.map((x) => (
              <li key={x.partId} className="flex items-center gap-3 py-2.5">
                <span className="w-12 shrink-0 text-right text-lg font-semibold tabular-nums">{x.suggest}×</span>
                <div className="min-w-0 flex-1">
                  <div className="font-medium">{x.name}</div>
                  <div className="text-xs text-neutral-500">
                    {why(x)} · sells {per(x.ratePerDay)}/day
                    {x.trend === "up" && <span className="text-amber-700 dark:text-amber-400"> · busier lately ({per(x.rate7)}/day this week)</span>}
                    {x.trend === "down" && ` · quieter lately (${per(x.rate7)}/day this week)`}
                  </div>
                </div>
                <div className="flex shrink-0 flex-col items-end gap-0.5">
                  <span className="text-xs text-neutral-500 tabular-nums">{x.printMinutes ? fmtHours(x.suggest * x.printMinutes) : ""}</span>
                  <Button size="sm" variant="primary" onClick={() => setStarting([x.partId])} aria-label={`Print ${x.name}`}>
                    Print
                  </Button>
                  <button
                    type="button"
                    onClick={() => setPrintAhead.mutate({ id: x.partId, on: false })}
                    disabled={setPrintAhead.isPending}
                    className="min-h-8 text-xs text-neutral-500 underline"
                    aria-label={`Don't suggest ${x.name}`}
                  >
                    Don't suggest
                  </button>
                </div>
              </li>
            ))}
          </ol>
        )}
      </section>

      {rest.length > 0 && (
        <section className="rounded-xl border border-neutral-200 bg-white p-4 shadow-sm dark:border-neutral-800 dark:bg-neutral-900">
          <button type="button" onClick={() => setShowAll(!showAll)} aria-expanded={showAll} className="flex min-h-9 w-full items-center justify-between text-left">
            <h2 className="font-semibold">Fine for now · {rest.length}</h2>
            <span className="text-sm text-indigo-700 dark:text-indigo-400">{showAll ? "Hide" : "Show"}</span>
          </button>
          {showAll && (
            <ul className="mt-1 divide-y divide-neutral-100 text-sm dark:divide-neutral-800">
              {rest.map((x) => (
                <li key={x.partId} className="flex items-center justify-between gap-3 py-2">
                  <span>{x.name}</span>
                  <span className="text-xs text-neutral-500">
                    {why(x)}
                    {x.status === "overstocked" && " · more than you need"}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {hidden.length > 0 && (
        <section className="rounded-xl border border-neutral-200 bg-white p-4 shadow-sm dark:border-neutral-800 dark:bg-neutral-900">
          <button type="button" onClick={() => setShowHidden(!showHidden)} aria-expanded={showHidden} className="flex min-h-9 w-full items-center justify-between text-left">
            <h2 className="font-semibold">Not suggested · {hidden.length}</h2>
            <span className="text-sm text-indigo-700 dark:text-indigo-400">{showHidden ? "Hide" : "Show"}</span>
          </button>
          {showHidden && (
            <ul className="mt-1 divide-y divide-neutral-100 text-sm dark:divide-neutral-800">
              {hidden.map((x) => (
                <li key={x.partId} className="flex items-center justify-between gap-3 py-2">
                  <span>{x.name}</span>
                  <Button size="sm" onClick={() => setPrintAhead.mutate({ id: x.partId, on: true })} disabled={setPrintAhead.isPending}>
                    Suggest again
                  </Button>
                </li>
              ))}
            </ul>
          )}
          <p className="mt-1 text-xs text-neutral-500">Still printed for orders as usual; just never suggested ahead. Same switch as “Suggest printing ahead” in the Parts catalog.</p>
        </section>
      )}

      {starting && (
        <LogPrintModal
          parts={(parts ?? []).filter((p) => p.active)}
          printers={printers ?? []}
          fill={
            starting.length
              ? { recipes: recipes ?? [], suggest: new Map(suggestions.map((x) => [x.partId, x.suggest])), focus: starting[0] === "*" ? [] : starting }
              : undefined
          }
          title="Start a print"
          submitLabel="Start print now"
          intro="Filled from your plate recipes for the printer, topped up with other suggested parts that share the plate. Change anything before starting."
          forOrders="Spare stock (What to Print)"
          onStarted={() => qc.invalidateQueries({ queryKey: ["forecast"] })}
          onClose={() => setStarting(null)}
        />
      )}

      <section className="space-y-2 text-xs text-neutral-500">
        <form
          className="flex flex-wrap items-center gap-2 text-sm text-neutral-700 dark:text-neutral-300"
          onSubmit={(e) => {
            e.preventDefault();
            const n = Math.round(Number(cover));
            if (n >= 1 && n !== r.coverDays) saveCover.mutate(n);
          }}
        >
          <label htmlFor="cover">Aim for about</label>
          <input id="cover" type="number" min="1" max="60" inputMode="numeric" value={cover} onChange={(e) => setCover(e.target.value)} className={`${inputClass} !w-20`} />
          <span>days of sales ready to pack.</span>
          <Button type="submit" size="sm" disabled={saveCover.isPending}>
            Update
          </Button>
        </form>
        <p>
          Pace is each part's units per day over the last {r.lookbackDays / 7} weeks, recent days counting most (normal pace now: about {r.normalOrdersPerDay} orders a
          day). It's recalculated every time you open this page.
          {r.closures.length > 0 && ` Left out as closed, plus the rush after reopening: ${r.closures.map((c) => `${shortDate(c.from)}–${shortDate(c.to)}`).join(", ")}.`}{" "}
          Suggestions top each part up to {r.coverDays} days of sales plus a margin for busier days. Spare on the shelf now: {fmtMoney(r.totals.spareValueNow)} in parts.
        </p>
      </section>
    </div>
  );
}
