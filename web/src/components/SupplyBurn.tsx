import { useState } from "react";
import { useRestock, useSupplyBurn } from "../api/resources";
import type { BurnRow } from "../api/types";
import { Button, Card, inputClass } from "./ui";

/** Matches the server: extra days of cover on top of delivery time. */
const SAFETY_DAYS = 3;
const DAY = 86_400_000;

const short = (ymd: string | null) => (ymd ? new Date(ymd + "T12:00").toLocaleDateString(undefined, { month: "short", day: "numeric" }) : "—");
const num = (n: number) => (n >= 10 || Number.isInteger(n) ? String(Math.round(n)) : n.toFixed(1));
const weeks = (days: number) => (days < 10 ? `${Math.round(days)} days` : `${num(days / 7)} wks`);

function storageGet(k: string) {
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
}
function storageSet(k: string, v: string) {
  try {
    localStorage.setItem(k, v);
  } catch {
    /* private mode */
  }
}

/** What to buy on an order placed today, to last until the order after next arrives. */
function buyNow(r: BurnRow, cadenceDays: number) {
  const perDay = r.perWeek / 7;
  const need = perDay * (cadenceDays + r.leadDays + SAFETY_DAYS) + r.committed - r.onHand;
  if (need <= 0) return null;
  return r.packSize ? { packs: Math.ceil(need / r.packSize), units: Math.ceil(need / r.packSize) * r.packSize } : { packs: null, units: Math.ceil(need) };
}

function Row({ r, cadenceDays, today }: { r: BurnRow; cadenceDays: number; today: string }) {
  const restock = useRestock();
  const soon = new Date(Date.now() + 7 * DAY).toISOString().slice(0, 10);
  const due = r.orderBy && r.perWeek > 0 ? (r.orderBy <= today ? "now" : r.orderBy <= soon ? "soon" : null) : null;
  const buy = r.perWeek > 0 ? buyNow(r, cadenceDays) : null;
  const perOrder = (r.perWeek / 7) * cadenceDays;

  return (
    <li className="space-y-1.5 py-3">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <div className="min-w-0">
          <span className="font-medium">{r.name}</span>
          {r.kind === "supply" && r.usedFor !== "all packages" && <span className="text-xs text-neutral-500"> · for {r.usedFor}</span>}
        </div>
        {due && (
          <span
            className={`rounded-full px-2 py-0.5 text-xs font-semibold ${
              due === "now" ? "bg-red-50 text-red-700 dark:bg-red-950 dark:text-red-300" : "bg-amber-50 text-amber-800 dark:bg-amber-950 dark:text-amber-200"
            }`}
          >
            {due === "now" ? "Order now" : `Order by ${short(r.orderBy)}`}
          </span>
        )}
      </div>
      <div className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm sm:grid-cols-4">
        <div>
          <div className="text-xs text-neutral-500">On hand</div>
          <div className="tabular-nums">
            {num(r.onHand)} {r.unit}
            {r.committed > 0 && <span className="text-xs text-neutral-500"> · {num(r.committed)} for open orders</span>}
          </div>
        </div>
        <div>
          <div className="text-xs text-neutral-500">Uses</div>
          <div className="tabular-nums" title={`90-day average: ${num(r.perWeek90)} a week`}>
            {r.perWeek > 0 ? `~${num(r.perWeek)} / week` : "none lately"}
          </div>
        </div>
        <div>
          <div className="text-xs text-neutral-500">Lasts until</div>
          <div className="tabular-nums">{r.daysLeft == null ? "—" : `${short(r.runsOutOn)} (${weeks(r.daysLeft)})`}</div>
        </div>
        <div>
          <div className="text-xs text-neutral-500">{r.packSize ? `A pack of ${num(r.packSize)} lasts` : "Order by"}</div>
          <div className="tabular-nums">{r.packSize ? (r.packLastsDays ? weeks(r.packLastsDays) : "—") : short(r.orderBy)}</div>
        </div>
      </div>
      {r.perWeek > 0 && (
        <p className="text-xs text-neutral-600 dark:text-neutral-400">
          Each order: ~{num(perOrder)} {r.unit}
          {r.packSize ? ` (${perOrder / r.packSize >= 0.95 ? `${num(perOrder / r.packSize)} pack${perOrder / r.packSize >= 1.5 ? "s" : ""}` : `1 pack every ${Math.max(2, Math.round(r.packSize / perOrder))} orders`})` : ""}
          {" · "}
          {buy ? (
            <span className="font-medium text-neutral-800 dark:text-neutral-200">
              buy {buy.packs != null ? `${buy.packs} pack${buy.packs > 1 ? "s" : ""} (${buy.units})` : `${buy.units} ${r.unit}`} on your next order
            </span>
          ) : (
            "nothing needed on your next order"
          )}
        </p>
      )}
      {r.packSize && (
        <Button size="sm" icon="plus" disabled={restock.isPending} onClick={() => restock.mutate({ kind: r.kind, id: r.id, amount: r.packSize! })}>
          Received a pack (+{num(r.packSize)})
        </Button>
      )}
    </li>
  );
}

export function SupplyBurn() {
  const [days, setDays] = useState(() => Number(storageGet("burn.days")) || 30);
  const { data, isLoading } = useSupplyBurn(days);
  const [cadenceWeeks, setCadence] = useState<number | null>(() => Number(storageGet("burn.cadence")) || null);
  const today = new Date().toISOString().slice(0, 10);

  if (isLoading || !data) return <Card className="text-sm text-neutral-500">Working out burn rates…</Card>;

  // Suggest a cadence: the shortest time any one pack lasts, in whole weeks (1–4), so no item needs more than ~1 pack per order.
  const lasts = data.rows.map((r) => r.packLastsDays).filter((d): d is number => d != null && d > 0);
  const suggested = lasts.length ? Math.min(4, Math.max(1, Math.floor(Math.min(...lasts) / 7))) : 2;
  const cadence = cadenceWeeks ?? suggested;
  const active = data.rows.filter((r) => r.perWeek > 0 && r.orderBy);
  const next = active.length ? active.reduce((a, b) => (a.orderBy! < b.orderBy! ? a : b)) : null;
  const noPack = data.rows.filter((r) => r.perWeek > 0 && !r.packSize);

  return (
    <Card className="mb-6 space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold">Burn rate &amp; reordering</h2>
          <p className="text-sm text-neutral-600 dark:text-neutral-400">
            ~{num(data.packagesPerWeek)} packages a week over the last {data.windowDays} days (90-day average {num(data.packagesPerWeek90)}).
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <label className="flex items-center gap-1.5 text-sm">
            <span className="text-neutral-600 dark:text-neutral-400">Based on last</span>
            <select
              className={`${inputClass} !w-auto`}
              value={days}
              onChange={(e) => {
                setDays(Number(e.target.value));
                storageSet("burn.days", e.target.value);
              }}
            >
              {[14, 30, 60, 90].map((d) => (
                <option key={d} value={d}>
                  {d} days
                </option>
              ))}
            </select>
          </label>
          <label className="flex items-center gap-1.5 text-sm">
            <span className="text-neutral-600 dark:text-neutral-400">I order every</span>
            <select
              className={`${inputClass} !w-auto`}
              value={cadence}
              onChange={(e) => {
                setCadence(Number(e.target.value));
                storageSet("burn.cadence", e.target.value);
              }}
            >
              {[1, 2, 3, 4, 6, 8].map((w) => (
                <option key={w} value={w}>
                  {w} week{w > 1 ? "s" : ""}
                  {w === suggested ? " (suggested)" : ""}
                </option>
              ))}
            </select>
          </label>
        </div>
      </div>

      {next && (
        <p className="rounded-lg bg-indigo-50 px-3 py-2 text-sm text-indigo-900 dark:bg-indigo-950/50 dark:text-indigo-200">
          {next.orderBy! <= today ? "Place a supply order now" : `Next supply order by ${short(next.orderBy)}`}: {next.name} runs out around {short(next.runsOutOn)}.
          {lasts.length > 0 && ` Suggested cadence: every ${suggested} week${suggested > 1 ? "s" : ""}, so nothing needs more than about a pack per order.`}
        </p>
      )}

      <ul className="divide-y divide-neutral-100 dark:divide-neutral-800">
        {data.rows.map((r) => (
          <Row key={r.kind + r.id} r={r} cadenceDays={cadence * 7} today={today} />
        ))}
      </ul>

      <p className="text-xs text-neutral-500">
        Rates come from orders placed (combined, digital and canceled orders use no box). Order-by dates leave {SAFETY_DAYS} days of slack on top of each item's delivery time.
        {data.unknownBox > 0 && ` ${data.unknownBox} recent order${data.unknownBox > 1 ? "s" : ""} had no box size; they're spread across sizes in proportion.`}
        {noPack.length > 0 && ` Add a pack size to ${noPack.map((r) => r.name).join(", ")} to get pack-based suggestions.`}
      </p>
    </Card>
  );
}
