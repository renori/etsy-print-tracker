import type { Order } from "../api/types";
import { fmtMoney } from "../lib/format";

/** "Est. net $12.40" on an open order; tap for the breakdown. */
export function SaleEstimate({ order }: { order: Order }) {
  const e = order.saleEstimate;
  if (!e) return null;
  const row = (label: string, value: number | null, minus = true, note?: string) => (
    <div className="flex justify-between gap-3">
      <dt className="text-neutral-500">
        {label}
        {note && <span className="block text-[11px] text-neutral-400">{note}</span>}
      </dt>
      <dd className="tabular-nums">{value == null ? "?" : `${minus ? "−" : ""}${fmtMoney(value)}`}</dd>
    </div>
  );
  return (
    <details className="mx-4 mb-3 rounded-lg border border-neutral-200 px-3 py-1.5 text-sm dark:border-neutral-700" onClick={(ev) => ev.stopPropagation()}>
      <summary className="flex min-h-9 cursor-pointer list-none items-center justify-between gap-3">
        <span className="text-neutral-600 dark:text-neutral-400">Est. net</span>
        <span className={`font-semibold tabular-nums ${e.net != null && e.net < 0 ? "text-red-700 dark:text-red-400" : ""}`}>
          {e.net == null ? "incomplete" : `≈ ${fmtMoney(e.net)}`}
        </span>
      </summary>
      <dl className="space-y-1 pt-1 pb-2">
        {row("Sale total", e.total, false)}
        {row("Sales tax", e.tax)}
        {row("Etsy fees (estimated)", e.fees)}
        {row("Shipping label", e.label, true, e.labelFrom || undefined)}
        {row("Production", e.production)}
        <div className="flex justify-between gap-3 border-t border-neutral-200 pt-1 font-semibold dark:border-neutral-700">
          <dt>Est. net</dt>
          <dd className="tabular-nums">{e.net == null ? "?" : fmtMoney(e.net)}</dd>
        </div>
        {e.gaps.length > 0 && <p className="text-xs text-amber-700 dark:text-amber-400">Missing: {e.gaps.join("; ")}.</p>}
      </dl>
    </details>
  );
}
