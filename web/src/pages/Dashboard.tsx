import { useState } from "react";
import { useCancelPlate, useFinishPlate, useLogPrint, useOrdersOpenCount, useQueue, useRebuildQueue, useStartPlate } from "../api/resources";
import { partsApi, printersApi } from "../api/resources";
import type { PlateRecipe, QueueEntry } from "../api/types";
import { fillPlate, matchRecipe, plateMinutes as estimateMinutes } from "../lib/plateFill";
import { fmtDateTime, fmtHours } from "../lib/format";
import { Modal } from "../components/Modal";
import { Button, Field, IconButton, PageHeader, Stepper, inputClass } from "../components/ui";

type StartChange = { parts: { partId: string; quantity: number }[]; printMinutes: number };

/** Change what goes on a plate before starting it (e.g. fill a 1-part plate). Extras end up as spare stock. */
function AdjustPlate({ entry, onStart, onCancel, busy }: { entry: QueueEntry; onStart: (c: StartChange) => void; onCancel: () => void; busy: boolean }) {
  const { data: allParts } = partsApi.useList();
  const [rows, setRows] = useState(entry.parts.map((p) => ({ partId: p.partId, quantity: p.quantity })));
  const [adding, setAdding] = useState("");
  const minutesOf = (id: string) => allParts?.find((p) => p.id === id)?.printMinutes ?? entry.parts.find((p) => p.partId === id)?.part?.printMinutes ?? 0;
  const nameOf = (id: string) => allParts?.find((p) => p.id === id)?.name ?? entry.parts.find((p) => p.partId === id)?.part?.name ?? "Part";
  const oldSum = entry.parts.reduce((s, p) => s + (p.part?.printMinutes ?? minutesOf(p.partId)) * p.quantity, 0);
  const newSum = rows.reduce((s, r) => s + minutesOf(r.partId) * r.quantity, 0);
  // Same rule as the server: scale the plate's time by the parts' print times.
  const estimate = Math.round(oldSum > 0 ? entry.printMinutes * (newSum / oldSum) : newSum || entry.printMinutes);
  const [minutes, setMinutes] = useState<string | null>(null);
  const original = new Map(entry.parts.map((p) => [p.partId, p.quantity]));
  const extras = rows.reduce((n, r) => n + Math.max(0, r.quantity - (original.get(r.partId) ?? 0)), 0);
  const active = (allParts ?? []).filter((p) => p.active && !rows.some((r) => r.partId === p.id));
  const total = rows.reduce((n, r) => n + r.quantity, 0);

  return (
    <div className="mt-3 space-y-2 rounded-lg border border-neutral-200 bg-white/70 p-3 dark:border-neutral-700 dark:bg-neutral-900/50">
      {rows.map((r, i) => (
        <div key={r.partId} className="flex flex-wrap items-center justify-between gap-2">
          <span className="min-w-0 flex-1 text-sm">
            {nameOf(r.partId)}
            {original.has(r.partId) && r.quantity !== original.get(r.partId) && <span className="text-xs text-neutral-500"> (queue asked for {original.get(r.partId)})</span>}
          </span>
          <Stepper label={`Quantity of ${nameOf(r.partId)}`} value={r.quantity} onChange={(v) => setRows(rows.map((x, j) => (j === i ? { ...x, quantity: v } : x)))} />
        </div>
      ))}
      {active.length > 0 && (
        <div className="flex gap-2">
          <select value={adding} onChange={(e) => setAdding(e.target.value)} aria-label="Add a part to this plate" className={`${inputClass} min-w-0 flex-1`}>
            <option value="">Add another part…</option>
            {active.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          <Button
            icon="plus"
            disabled={!adding}
            onClick={() => {
              setRows([...rows, { partId: adding, quantity: 1 }]);
              setAdding("");
            }}
          >
            Add
          </Button>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <label htmlFor={`min-${entry.id}`} className="text-neutral-600 dark:text-neutral-400">
          Print time
        </label>
        <input
          id={`min-${entry.id}`}
          type="number"
          min="1"
          inputMode="numeric"
          value={minutes ?? estimate}
          onChange={(e) => setMinutes(e.target.value)}
          className={`${inputClass} !w-24 tabular-nums`}
        />
        <span className="text-neutral-500">min{minutes == null ? " (estimated)" : ""}</span>
        {extras > 0 && <span className="text-xs text-emerald-700 dark:text-emerald-400">+{extras} extra go to stock when done</span>}
      </div>
      <div className="flex flex-wrap gap-2">
        <Button
          variant="primary"
          icon="play"
          disabled={busy || total === 0}
          onClick={() => onStart({ parts: rows.filter((r) => r.quantity > 0), printMinutes: Math.max(1, Math.round(Number(minutes ?? estimate)) || estimate) })}
        >
          Start with {total} part{total === 1 ? "" : "s"}
        </Button>
        <Button variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

/** A failed or stopped plate: count what came off usable (often nothing); the rest gets queued again. */
function CancelPlate({ entry, onClose }: { entry: QueueEntry; onClose: () => void }) {
  const { mutate: cancel, isPending, error } = useCancelPlate();
  const [kept, setKept] = useState(entry.parts.map((p) => ({ partId: p.partId, quantity: 0, max: p.quantity, name: p.part?.name ?? "Part" })));
  const keptTotal = kept.reduce((n, k) => n + k.quantity, 0);
  return (
    <div className="mt-3 space-y-2 rounded-lg border border-red-200 bg-white/70 p-3 dark:border-red-900 dark:bg-neutral-900/50">
      <p className="text-sm font-medium">Cancel this print?</p>
      <p className="text-xs text-neutral-600 dark:text-neutral-400">
        Nothing goes to stock unless you count it below. Parts still needed for orders are put back in the queue.
      </p>
      {kept.map((k, i) => (
        <div key={k.partId} className="flex flex-wrap items-center justify-between gap-2">
          <span className="min-w-0 flex-1 text-sm">
            {k.name} <span className="text-xs text-neutral-500">usable, of {k.max}</span>
          </span>
          <Stepper label={`Usable ${k.name}`} value={k.quantity} min={0} max={k.max} onChange={(v) => setKept(kept.map((x, j) => (j === i ? { ...x, quantity: v } : x)))} />
        </div>
      ))}
      {error && <p className="text-sm text-red-700 dark:text-red-400">{(error as Error).message}</p>}
      <div className="flex flex-wrap gap-2">
        <Button
          variant="danger"
          icon="x"
          disabled={isPending}
          onClick={() => cancel({ id: entry.id, kept: kept.filter((k) => k.quantity > 0).map(({ partId, quantity }) => ({ partId, quantity })) })}
        >
          {isPending ? "Canceling…" : keptTotal ? `Cancel · keep ${keptTotal}` : "Cancel print · nothing kept"}
        </Button>
        <Button variant="ghost" onClick={onClose}>
          Keep printing
        </Button>
      </div>
    </div>
  );
}

function PlateCard({ entry, onStart, onDone, busy }: { entry: QueueEntry; onStart: (change?: StartChange) => void; onDone: () => void; busy: boolean }) {
  const [adjusting, setAdjusting] = useState(false);
  const [canceling, setCanceling] = useState(false);
  const now = Date.now();
  const finish = new Date(entry.plannedFinish).getTime();
  const start = new Date(entry.startedAt ?? entry.plannedStart).getTime();
  const finished = entry.started && finish <= now;
  const pct = entry.started ? Math.min(100, Math.max(0, ((now - start) / (finish - start)) * 100)) : 0;

  return (
    <div
      className={`rounded-xl border p-4 shadow-sm ${
        finished
          ? "border-emerald-300 bg-emerald-50 dark:border-emerald-800 dark:bg-emerald-950/30"
          : entry.started
            ? "border-amber-300 bg-amber-50 dark:border-amber-800 dark:bg-amber-950/30"
            : "border-neutral-200 bg-white dark:border-neutral-800 dark:bg-neutral-900"
      }`}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-[12rem] flex-1">
          <div className="font-semibold">{entry.label}</div>
          <div className="mt-0.5 text-sm text-neutral-600 dark:text-neutral-400">
            {fmtDateTime(entry.plannedStart)} → {fmtDateTime(entry.plannedFinish)}
          </div>
          <div className="text-xs text-neutral-500">
            {Math.round(entry.printMinutes)} min{entry.forOrders && ` · ${entry.forOrders}`}
            {entry.manualEntry && !/logged by hand|What to Print/i.test(entry.forOrders ?? "") && " · logged by hand"}
          </div>
        </div>
        {!entry.started ? (
          !adjusting && (
            <div className="flex w-full gap-2 sm:w-auto">
              <Button icon="edit" onClick={() => setAdjusting(true)} disabled={busy} className="flex-1 sm:flex-none">
                Adjust
              </Button>
              <Button icon="play" onClick={() => onStart()} disabled={busy} className="flex-1 sm:flex-none">
                Start
              </Button>
            </div>
          )
        ) : (
          !canceling && (
            <div className="flex w-full gap-2 sm:w-auto">
              <Button icon="x" onClick={() => setCanceling(true)} disabled={busy} className="flex-1 sm:flex-none">
                Failed / cancel
              </Button>
              <Button variant="success" icon="check" onClick={onDone} disabled={busy} className="flex-1 sm:flex-none">
                {finished ? "Take off · Done" : "Done"}
              </Button>
            </div>
          )
        )}
      </div>
      {!entry.started && adjusting && (
        <AdjustPlate
          entry={entry}
          busy={busy}
          onCancel={() => setAdjusting(false)}
          onStart={(c) => {
            onStart(c);
            setAdjusting(false);
          }}
        />
      )}
      {entry.started && canceling && <CancelPlate entry={entry} onClose={() => setCanceling(false)} />}
      {entry.started && (
        <div className="mt-3 h-1.5 overflow-hidden rounded-full bg-black/10 dark:bg-white/10" role="progressbar" aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100} aria-label="Print progress">
          <div className={`h-full rounded-full ${finished ? "bg-emerald-600" : "bg-amber-500"}`} style={{ width: `${pct}%` }} />
        </div>
      )}
    </div>
  );
}

export function Dashboard() {
  const { data: queue, isLoading } = useQueue();
  const { data: printers } = printersApi.useList();
  const { data: parts } = partsApi.useList();
  const { mutate: rebuild, isPending: rebuilding } = useRebuildQueue();
  const { mutate: start, isPending: starting } = useStartPlate();
  const { mutate: finish, isPending: finishing } = useFinishPlate();
  const openOrders = useOrdersOpenCount();
  const [loggingPrint, setLoggingPrint] = useState(false);

  const printing = (queue ?? []).filter((q) => q.started && !q.done);
  const plannedMinutes = (queue ?? []).reduce((s, q) => s + q.printMinutes, 0);
  const activePrinters = (printers ?? []).filter((p) => p.active);

  const byPrinter = new Map<string, QueueEntry[]>();
  for (const p of activePrinters) byPrinter.set(p.id, []);
  for (const entry of queue ?? []) {
    const key = entry.printerId ?? "unassigned";
    if (!byPrinter.has(key)) byPrinter.set(key, []);
    byPrinter.get(key)!.push(entry);
  }

  return (
    <div>
      <PageHeader
        title="Print Queue"
        subtitle={`${openOrders} open order${openOrders === 1 ? "" : "s"} · ${printing.length} printing · ${fmtHours(plannedMinutes)} queued`}
        actions={
          <>
            <Button icon="plus" onClick={() => setLoggingPrint(true)}>
              Log a print
            </Button>
            <Button variant="primary" icon="refresh" onClick={() => rebuild()} disabled={rebuilding}>
              {rebuilding ? "Rebuilding…" : "Rebuild"}
            </Button>
          </>
        }
      />

      {isLoading ? (
        <p className="py-10 text-center text-neutral-500">Loading…</p>
      ) : (
        <div className="space-y-6">
          {[...byPrinter.entries()].map(([printerId, entries]) => {
            const printer = activePrinters.find((p) => p.id === printerId);
            const sorted = [...entries].sort((a, b) => new Date(a.plannedStart).getTime() - new Date(b.plannedStart).getTime());
            return (
              <section key={printerId} className="space-y-2.5">
                <h2 className="flex items-center gap-2 text-sm font-semibold tracking-wide text-neutral-600 uppercase dark:text-neutral-400">
                  {printer?.name ?? "Any printer"}
                  <span className="font-normal normal-case text-neutral-500">· {sorted.length ? `${sorted.length} plate${sorted.length > 1 ? "s" : ""}` : "idle"}</span>
                </h2>
                {sorted.map((entry) => (
                  <PlateCard key={entry.id} entry={entry} busy={starting || finishing} onStart={(change) => start(change ? { id: entry.id, ...change } : entry.id)} onDone={() => finish(entry.id)} />
                ))}
                {sorted.length === 0 && (
                  <p className="rounded-xl border border-dashed border-neutral-300 p-4 text-sm text-neutral-500 dark:border-neutral-700">Nothing queued for this printer.</p>
                )}
              </section>
            );
          })}
          {(queue ?? []).length === 0 && activePrinters.length === 0 && (
            <p className="py-10 text-center text-neutral-500">Nothing queued — all caught up.</p>
          )}
        </div>
      )}

      {loggingPrint && <LogPrintModal parts={(parts ?? []).filter((p) => p.active)} printers={printers ?? []} onClose={() => setLoggingPrint(false)} />}
    </div>
  );
}

export function LogPrintModal({
  parts,
  printers,
  onClose,
  initialRows,
  fill,
  title = "Log a print",
  intro = "For a plate you already started without tapping Start. It's logged as started now.",
  forOrders,
  onStarted,
  submitLabel = "Add — started now",
}: {
  parts: { id: string; name: string; printMinutes?: number }[];
  printers: { id: string; name: string; active: boolean }[];
  onClose: () => void;
  /** Parts to prefill; still editable. */
  initialRows?: { partId: string; quantity: number }[];
  /** Prefill from plate recipes: `focus` parts go on the plate, other suggested parts fill the room left on the printer's recipe. */
  fill?: { recipes: PlateRecipe[]; suggest: Map<string, number>; focus: string[] };
  title?: string;
  intro?: string;
  forOrders?: string;
  onStarted?: () => void;
  submitLabel?: string;
}) {
  const { mutate: logPrint, isPending } = useLogPrint();
  const active = printers.filter((p) => p.active);
  const activeIds = active.map((p) => p.id);
  const fillParts = parts.map((p) => ({ id: p.id, printMinutes: p.printMinutes ?? 0 }));
  const plan = (pid: string) => (fill ? fillPlate({ ...fill, printerId: pid, activePrinterIds: activeIds, parts: fillParts }) : null);
  const [first] = useState(() => {
    const pid = active.length === 1 ? active[0].id : "";
    const p = plan(pid);
    // With "Any", take the printer the best recipe is for.
    return { printerId: pid || p?.recipe?.printerId || "", rows: p?.rows };
  });
  const [rows, setRows] = useState<{ partId: string; quantity: number }[]>(first.rows?.length ? first.rows : initialRows?.length ? initialRows : [{ partId: "", quantity: 1 }]);
  const [printerId, setPrinterId] = useState(first.printerId);
  const [edited, setEdited] = useState(false);
  const [printMinutes, setPrintMinutes] = useState<string>("");
  const chosen = rows.filter((r) => r.partId && r.quantity > 0);
  const editRows = (next: { partId: string; quantity: number }[]) => {
    setRows(next);
    setEdited(true);
  };
  const setRow = (i: number, patch: Partial<{ partId: string; quantity: number }>) => editRows(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const refill = (pid: string) => {
    const p = plan(pid);
    if (p?.rows.length) setRows(p.rows);
    setEdited(false);
  };
  const choosePrinter = (pid: string) => {
    setPrinterId(pid);
    // Untouched prefill follows the printer's own recipes (e.g. 3 per plate on one, 1 on another).
    if (fill && !edited) refill(pid);
  };
  const recipe = fill ? matchRecipe(fill.recipes, printerId, activeIds, chosen) : null;
  const maxOf = (partId: string) => recipe?.parts.find((p) => p.partId === partId)?.maxCount;
  const room = recipe ? recipe.parts.filter((p) => (chosen.find((r) => r.partId === p.partId)?.quantity ?? 0) < p.maxCount) : [];
  const estimate = fill && chosen.length ? estimateMinutes(recipe, chosen, fillParts) : null;
  const nameOf = (id: string) => parts.find((p) => p.id === id)?.name ?? "part";
  const printerName = printers.find((p) => p.id === printerId)?.name;

  return (
    <Modal title={title} onClose={onClose}>
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (!chosen.length) return;
          logPrint(
            {
              printerId: printerId || null,
              // The recipe's plate time when it has one; otherwise the server adds up catalog times.
              printMinutes: printMinutes ? Number(printMinutes) : recipe?.plateMinutes != null && estimate ? estimate : undefined,
              forOrders,
              parts: chosen,
            },
            {
              onSuccess: () => {
                onStarted?.();
                onClose();
              },
            },
          );
        }}
      >
        <p className="text-sm text-neutral-600 dark:text-neutral-400">{intro}</p>
        <fieldset className="space-y-3">
          <legend className="mb-1 text-sm font-medium text-neutral-700 dark:text-neutral-300">Parts on the plate</legend>
          {rows.map((r, i) => (
            <div key={i} className="space-y-2 rounded-lg border border-neutral-200 p-2.5 dark:border-neutral-700">
              <div className="flex gap-2">
                <select
                  className={`${inputClass} min-w-0 flex-1`}
                  value={r.partId}
                  onChange={(e) => setRow(i, { partId: e.target.value })}
                  aria-label={`Part ${i + 1}`}
                  required={i === 0}
                >
                  <option value="">Choose a part…</option>
                  {parts
                    .filter((p) => p.id === r.partId || !rows.some((x) => x.partId === p.id))
                    .map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                </select>
                {rows.length > 1 && (
                  <IconButton icon="x" label={`Remove part ${i + 1}`} onClick={() => editRows(rows.filter((_, j) => j !== i))} />
                )}
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm text-neutral-600 dark:text-neutral-400">How many</span>
                <Stepper value={r.quantity} min={1} onChange={(v) => setRow(i, { quantity: v })} label={`Quantity of part ${i + 1}`} />
              </div>
              {fill && r.partId && maxOf(r.partId) != null && r.quantity > maxOf(r.partId)! && (
                <p className="text-xs text-amber-700 dark:text-amber-400">More than the plate recipe fits ({maxOf(r.partId)} per plate).</p>
              )}
            </div>
          ))}
          <div className="flex flex-wrap gap-2">
            <Button icon="plus" onClick={() => editRows([...rows, { partId: "", quantity: 1 }])} disabled={rows.length >= parts.length}>
              Add another part
            </Button>
            {fill && edited && (
              <Button onClick={() => refill(printerId)}>Refill from recipe</Button>
            )}
          </div>
          {fill && chosen.length > 0 && (
            <p className="text-xs text-neutral-500" aria-live="polite">
              {recipe ? (
                <>
                  Plate recipe{recipe.name ? ` “${recipe.name}”` : ""}
                  {recipe.printerId ? ` on ${printers.find((p) => p.id === recipe.printerId)?.name ?? "its printer"}` : ""}: up to{" "}
                  {recipe.parts.map((p) => `${p.maxCount} ${nameOf(p.partId)}`).join(", ")}.
                  {room.length > 0 && (
                    <>
                      {" "}
                      <button
                        type="button"
                        className="text-indigo-700 underline dark:text-indigo-400"
                        onClick={() =>
                          editRows([
                            ...rows.filter((r) => r.partId),
                            ...recipe.parts.filter((p) => !chosen.some((r) => r.partId === p.partId)).map((p) => ({ partId: p.partId, quantity: p.maxCount })),
                          ].map((r) => ({ ...r, quantity: Math.max(r.quantity, maxOf(r.partId) ?? r.quantity) })))
                        }
                      >
                        Fill the plate
                      </button>
                    </>
                  )}
                </>
              ) : (
                `No plate recipe${printerName ? ` on ${printerName}` : ""} has ${chosen.length > 1 ? "these parts together" : "this part"}, so the queue would plan 1 per plate. Add one under Plate Recipes to set how many fit.`
              )}
            </p>
          )}
        </fieldset>
        <fieldset>
          <legend className="mb-1 text-sm font-medium text-neutral-700 dark:text-neutral-300">Printer</legend>
          <div className="flex flex-wrap gap-2">
            {[{ id: "", name: "Any" }, ...active].map((p) => (
              <button
                key={p.id || "any"}
                type="button"
                aria-pressed={printerId === p.id}
                onClick={() => choosePrinter(p.id)}
                className={`min-h-11 min-w-16 rounded-lg border px-4 text-sm font-medium ${
                  printerId === p.id ? "border-indigo-600 bg-indigo-600 text-white" : "border-neutral-300 bg-white dark:border-neutral-700 dark:bg-neutral-800"
                }`}
              >
                {p.name}
              </button>
            ))}
          </div>
        </fieldset>
        <Field
          label="Print minutes"
          hint={estimate ? `Leave blank for ≈ ${fmtHours(estimate)} (${recipe?.plateMinutes != null ? "plate recipe time" : "catalog time"}).` : "Leave blank to use the catalog time."}
        >
          <input type="number" inputMode="numeric" className={inputClass} value={printMinutes} placeholder={estimate ? String(estimate) : undefined} onChange={(e) => setPrintMinutes(e.target.value)} />
        </Field>
        <Button type="submit" variant="primary" size="lg" disabled={isPending || !chosen.length} className="w-full">
          {isPending ? "Adding…" : submitLabel}
        </Button>
      </form>
    </Modal>
  );
}
