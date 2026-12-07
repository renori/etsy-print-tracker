import { db } from "./db.js";
import { loadMappings, parseLines, resolveLines } from "./orderLines.js";
import { printedStockReport } from "../scheduler/queue.js";

/**
 * Print suggestions from sales history: how fast each part sells on a normal
 * day, and what's worth printing when a printer would otherwise sit idle.
 * Suggestions only: nothing is queued or enforced.
 *
 * - Normal pace: units per day over the last LOOKBACK days, recent days
 *   weighted more (half-life HALF_LIFE days). Days the shop was closed (gaps
 *   of CLOSED_GAP+ days with no orders) and the REBOUND days after reopening
 *   are left out, so a vacation and its rush don't skew it.
 * - Comfortable spare = pace × cover days + safety, where safety =
 *   z × daily spread × √cover days (z = 1.28 ≈ enough for 9 weeks in 10),
 *   rounded up; parts selling under MIN_RATE a day get 0, or 1 if they sold
 *   recently.
 */
const LOOKBACK = 56;
const HALF_LIFE = 21;
const CLOSED_GAP = 4;
const REBOUND = 10;
const Z = 1.28;
const MIN_RATE = 1 / 14;

const DAY = 86_400_000;
const dayKey = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate());

export interface Closure {
  from: string;
  to: string;
  days: number;
}

/** Stretches of CLOSED_GAP+ days with no Etsy orders (vacation mode, holidays) since the first order. */
export function detectClosures(orderDays: Set<string>, first: Date, today: Date): Closure[] {
  const out: Closure[] = [];
  let runStart: Date | null = null;
  for (let d = startOfDay(first); d < startOfDay(today); d = new Date(d.getTime() + DAY)) {
    const empty = !orderDays.has(dayKey(d));
    if (empty && !runStart) runStart = d;
    if (!empty && runStart) {
      const days = Math.round((d.getTime() - runStart.getTime()) / DAY);
      if (days >= CLOSED_GAP) out.push({ from: dayKey(runStart), to: dayKey(new Date(d.getTime() - DAY)), days });
      runStart = null;
    }
  }
  return out;
}

export async function forecastReport() {
  const settings = await db.forecastSettings.upsert({ where: { id: 1 }, create: { id: 1 }, update: {} });
  const cover = settings.coverDays;
  const today = new Date();
  const since = new Date(startOfDay(today).getTime() - LOOKBACK * DAY);

  const [allDates, recent, mappings, stock] = await Promise.all([
    db.order.findMany({ where: { etsyOrderId: { not: { startsWith: "R-" } } }, select: { orderedAt: true, etsyOrderId: true } }),
    db.order.findMany({
      where: { orderedAt: { gte: since }, digital: false },
      select: { orderedAt: true, etsyOrderId: true, etsyLines: true, parts: { select: { partId: true, quantity: true } } },
    }),
    loadMappings(),
    printedStockReport(),
  ]);

  // Which days the shop was open: closures and the rush right after reopening don't count as normal days.
  const etsy = allDates.filter((o) => /^\d+$/.test(o.etsyOrderId));
  const orderDays = new Set(etsy.map((o) => dayKey(o.orderedAt)));
  const first = etsy.reduce<Date | null>((m, o) => (!m || o.orderedAt < m ? o.orderedAt : m), null) ?? today;
  const closures = detectClosures(orderDays, first, today);
  const abnormal = new Set<string>();
  for (const c of closures) {
    const from = new Date(`${c.from}T12:00:00`);
    for (let i = 0; i < c.days + REBOUND; i++) abnormal.add(dayKey(new Date(from.getTime() + i * DAY)));
  }

  // Units per part per day (Etsy orders only; replacements aren't demand).
  const perDay = new Map<string, Map<string, number>>(); // partId → day → units
  for (const o of recent) {
    if (!/^\d+$/.test(o.etsyOrderId)) continue;
    let parts = o.parts;
    if (!parts.length) parts = resolveLines(parseLines(o.etsyLines), mappings).parts;
    const k = dayKey(o.orderedAt);
    for (const p of parts) {
      const m = perDay.get(p.partId) ?? new Map<string, number>();
      m.set(k, (m.get(k) ?? 0) + p.quantity);
      perDay.set(p.partId, m);
    }
  }

  // Normal open days in the window, with recency weights.
  const days: { key: string; w: number }[] = [];
  const firstDay = startOfDay(first) > since ? startOfDay(first) : since;
  for (let d = firstDay; d < startOfDay(today); d = new Date(d.getTime() + DAY)) {
    const key = dayKey(d);
    if (abnormal.has(key)) continue;
    const age = (startOfDay(today).getTime() - d.getTime()) / DAY;
    days.push({ key, w: Math.pow(0.5, age / HALF_LIFE) });
  }
  const wSum = days.reduce((s, d) => s + d.w, 0);

  const rows = stock
    .filter((r) => r.part.active)
    .map((r) => {
      const m = perDay.get(r.part.id) ?? new Map<string, number>();
      const xs = days.map((d) => ({ x: m.get(d.key) ?? 0, w: d.w }));
      const rate = wSum ? xs.reduce((s, v) => s + v.x * v.w, 0) / wSum : 0;
      const variance = wSum ? xs.reduce((s, v) => s + v.w * (v.x - rate) ** 2, 0) / wSum : 0;
      const soldRecently = [...m.values()].some((v) => v > 0);
      // Plain average over the last N normal open days, for comparison with the weighted pace.
      const recentRate = (n: number) => {
        const win = days.slice(-n);
        return win.length ? Math.round((win.reduce((s2, d) => s2 + (m.get(d.key) ?? 0), 0) / win.length) * 100) / 100 : 0;
      };
      const rate7 = recentRate(7);
      const rate30 = recentRate(30);
      const recommended = !r.part.printAhead
        ? 0 // left out of suggestions by choice
        : rate < MIN_RATE ? (soldRecently ? 1 : 0) : Math.ceil(rate * cover + Z * Math.sqrt(variance) * Math.sqrt(cover));
      // Spare = what's on the shelf (or printing) beyond what open orders need.
      const spare = r.onHand + r.printingNow - r.needed;
      const daysOfCover = rate > 0 ? Math.max(0, spare) / rate : null;
      const cost = r.part.cost || 0;
      return {
        partId: r.part.id,
        name: r.part.name,
        ratePerDay: Math.round(rate * 100) / 100,
        rate7,
        rate30,
        trend: rate >= MIN_RATE && rate7 > rate * 1.4 ? "up" : rate >= MIN_RATE && rate7 < rate * 0.6 ? "down" : "steady",
        unitsLast30: [...m.entries()].filter(([k]) => new Date(`${k}T12:00:00`).getTime() > today.getTime() - 30 * DAY).reduce((s, [, v]) => s + v, 0),
        onHand: r.onHand,
        heldForOrders: r.needed,
        printing: r.printingNow,
        spare,
        daysOfCover: daysOfCover == null ? null : Math.round(daysOfCover * 10) / 10,
        recommended,
        /** Print this many to get back to a comfortable spare (0 = fine as is). */
        suggest: r.part.printAhead ? Math.max(0, recommended - spare) : 0, // open orders' needs are in the print queue either way
        printMinutes: r.part.printMinutes,
        printAhead: r.part.printAhead,
        unitCost: cost,
        status:
          spare < 0
            ? "short"
            : rate >= MIN_RATE && daysOfCover != null && daysOfCover < cover / 2
              ? "low"
              : spare > Math.max(recommended * 2, recommended + 3)
                ? "overstocked"
                : "ok",
      };
    })
    // Most urgent first: parts that will run out soonest (relative to the cover period), then by pace.
    .sort((a, b) => {
      const urgency = (x: { suggest: number; daysOfCover: number | null; spare: number }) => (x.suggest === 0 ? Infinity : x.spare < 0 ? -1 : (x.daysOfCover ?? 0));
      return urgency(a) - urgency(b) || b.ratePerDay - a.ratePerDay || a.name.localeCompare(b.name);
    });

  // When each printer runs out of queued work (and so is free for a suggestion).
  const [printers, queue] = await Promise.all([
    db.printer.findMany({ where: { active: true }, select: { id: true, name: true } }),
    db.plateQueueEntry.findMany({ where: { done: false }, select: { printerId: true, plannedFinish: true, printMinutes: true } }),
  ]);
  const printerLoad = printers.map((p) => {
    const mine = queue.filter((q) => q.printerId === p.id);
    const end = mine.reduce<Date | null>((m, q) => (!m || q.plannedFinish > m ? q.plannedFinish : m), null);
    return { printer: p.name, queuedHours: Math.round((mine.reduce((s2, q) => s2 + q.printMinutes, 0) / 60) * 10) / 10, idleFrom: end && end > today ? end : null };
  });

  const money = (n: number) => Math.round(n * 100) / 100;
  return {
    coverDays: cover,
    lookbackDays: LOOKBACK,
    closures,
    normalOrdersPerDay: Math.round((days.length ? etsy.filter((o) => days.some((d) => d.key === dayKey(o.orderedAt))).length / days.length : 0) * 10) / 10,
    rows,
    printerLoad,
    totals: {
      spareValueNow: money(rows.reduce((s2, r) => s2 + Math.max(0, r.spare) * r.unitCost, 0)),
      suggestedUnits: rows.reduce((s2, r) => s2 + r.suggest, 0),
      suggestedValue: money(rows.reduce((s2, r) => s2 + r.suggest * r.unitCost, 0)),
      suggestedHours: Math.round((rows.reduce((s2, r) => s2 + r.suggest * r.printMinutes, 0) / 60) * 10) / 10,
    },
  };
}
