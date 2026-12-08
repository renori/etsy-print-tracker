import { db } from "./db.js";
import { parseLines } from "./orderLines.js";
import { parseDaysPattern } from "../scheduler/windows.js";
import { parseClockTime } from "../scheduler/time.js";

/**
 * Shipment planner: splits open orders into the upcoming drop-offs (the
 * post-office days in Schedule settings), at most `shipmentCap` items each.
 *
 * Orders that share a package (Order.shipWith) move as one. Packages are
 * placed most-urgent first (Etsy ship-by date, else ordered + "ship within"
 * days) into the earliest drop-off that still has room. A package bigger
 * than the cap gets a drop-off to itself. Anything that lands after its
 * ship-by date is flagged late; anything past the planning horizon is "later".
 */

const HORIZON_SHIPMENTS = 6;
const DAY = 86_400_000;
const NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** "Mon, Thu" → [1, 4]. */
export function shipDays(pattern: string): number[] {
  try {
    const m = parseDaysPattern(pattern || "");
    return m.kind === "weekly" ? [...m.days].sort() : [];
  } catch {
    return []; // unreadable setting: no drop-offs planned until it's fixed
  }
}

export const dayNames = (days: number[]) => days.map((d) => NAMES[d]).join(", ");

/** The next `count` drop-off times from `now` (today counts if before the drop-off time). */
export function upcomingShipDates(days: number[], time: string, now: Date, count = HORIZON_SHIPMENTS): Date[] {
  if (!days.length) return [];
  const mins = parseClockTime(time || "12:00") ?? 12 * 60;
  const out: Date[] = [];
  for (let i = 0; out.length < count && i < 60; i++) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + i, Math.floor(mins / 60), mins % 60);
    if (days.includes(d.getDay()) && d > now) out.push(d);
  }
  return out;
}

type PlanOrder = {
  id: string;
  etsyOrderId: string;
  buyerName: string;
  orderedAt: Date;
  etsyShipBy: Date | null;
  shipWith: string | null;
  packed: boolean;
  labelBought: boolean;
  status: string;
  etsyLines: string | null;
  parts: { quantity: number }[];
};

export const itemsIn = (o: Pick<PlanOrder, "parts" | "etsyLines">) =>
  o.parts.reduce((n, p) => n + p.quantity, 0) || parseLines(o.etsyLines).reduce((n, l) => n + l.quantity, 0) || 1;

export interface PlannedOrder {
  id: string;
  etsyOrderId: string;
  buyerName: string;
  items: number;
  shipBy: string;
  ready: boolean;
  packed: boolean;
  late: boolean;
}

export function planShipments(orders: PlanOrder[], opts: { days: number[]; time: string; cap: number; shipWithinDays: number; now: Date }) {
  const dates = upcomingShipDates(opts.days, opts.time, opts.now);
  const deadline = (o: PlanOrder) => o.etsyShipBy ?? new Date(o.orderedAt.getTime() + opts.shipWithinDays * DAY);

  // Packages: a main order plus anything riding along with it.
  const byEtsy = new Map(orders.map((o) => [o.etsyOrderId, o]));
  const packages = new Map<string, PlanOrder[]>();
  for (const o of orders) {
    const main = o.shipWith && byEtsy.has(o.shipWith) ? o.shipWith : o.etsyOrderId;
    packages.set(main, [...(packages.get(main) ?? []), o]);
  }
  const list = [...packages.values()]
    .map((members) => ({
      members,
      items: members.reduce((n, o) => n + itemsIn(o), 0),
      due: new Date(Math.min(...members.map((o) => deadline(o).getTime()))),
      first: new Date(Math.min(...members.map((o) => o.orderedAt.getTime()))),
    }))
    .sort((a, b) => a.due.getTime() - b.due.getTime() || a.first.getTime() - b.first.getTime());

  const slots = dates.map((date) => ({ date, items: 0, orders: [] as PlannedOrder[] }));
  const later: PlannedOrder[] = [];
  for (const pkg of list) {
    const slot = slots.find((s) => s.items === 0 || s.items + pkg.items <= opts.cap);
    const toPlanned = (o: PlanOrder, when: Date | null): PlannedOrder => ({
      id: o.id,
      etsyOrderId: o.etsyOrderId,
      buyerName: o.buyerName,
      items: itemsIn(o),
      shipBy: deadline(o).toISOString(),
      ready: o.packed || o.status === "READY_FROM_STOCK" || o.status === "READY_LABEL_BOUGHT",
      packed: o.packed,
      // Late if this drop-off is after the end of its ship-by day.
      late: when ? when.getTime() > new Date(deadline(o).getFullYear(), deadline(o).getMonth(), deadline(o).getDate(), 23, 59).getTime() : true,
    });
    if (slot) {
      slot.items += pkg.items;
      slot.orders.push(...pkg.members.map((o) => toPlanned(o, slot.date)));
    } else later.push(...pkg.members.map((o) => toPlanned(o, null)));
  }

  return {
    shipments: slots.map((s) => ({
      date: s.date.toISOString(),
      label: `${NAMES[s.date.getDay()]} ${s.date.toLocaleDateString("en-US", { month: "short", day: "numeric" })}`,
      items: s.items,
      cap: opts.cap,
      orders: s.orders,
      ready: s.orders.filter((o) => o.ready).length,
      packed: s.orders.filter((o) => o.packed).length,
      late: s.orders.filter((o) => o.late).length,
    })),
    later,
  };
}

export async function shipmentPlan(now = new Date()) {
  const settings = await db.scheduleSettings.upsert({ where: { id: 1 }, create: { id: 1 }, update: {} });
  const orders = await db.order.findMany({
    where: { status: { not: "SHIPPED" }, digital: false, awaitingPayment: false },
    select: { id: true, etsyOrderId: true, buyerName: true, orderedAt: true, etsyShipBy: true, shipWith: true, packed: true, labelBought: true, status: true, etsyLines: true, parts: { select: { quantity: true } } },
  });
  const days = shipDays(settings.postOfficeDays);
  const plan = planShipments(orders, { days, time: settings.postOfficeTime, cap: settings.shipmentCap, shipWithinDays: settings.shipWithinDays, now });
  return { settings: { days, time: settings.postOfficeTime, cap: settings.shipmentCap, pattern: settings.postOfficeDays }, ...plan };
}
