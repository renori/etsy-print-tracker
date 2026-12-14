import { db } from "./db.js";
import { boxForOrder, normBoxName } from "./boxes.js";
import type { Tx } from "./stock.js";

/**
 * Shipping-supply burn rate: how fast boxes and packing supplies get used,
 * from how many packages went out recently, and when to reorder.
 *
 * A "package" is one order that gets its own box: digital, canceled and
 * unpaid orders don't use any, and an order riding in another order's box
 * (shipWith) doesn't use a second one.
 */

const DAY = 86_400_000;
const DEFAULT_LEAD = 3;
/** Extra days of cover on top of the lead time, so a slow delivery doesn't leave you short. */
export const SAFETY_DAYS = 3;

const parseOnlyFor = (s: string | null | undefined) =>
  (s ?? "")
    .split(",")
    .map((x) => normBoxName(x))
    .filter(Boolean);

export interface BurnRow {
  kind: "box" | "supply";
  id: string;
  name: string;
  unit: string;
  onHand: number;
  /** Already spoken for by open orders that aren't packed yet. */
  committed: number;
  perWeek: number;
  /** The same over the last 90 days, for context. */
  perWeek90: number;
  /** Days until it runs out at this rate (null when nothing is being used). */
  daysLeft: number | null;
  runsOutOn: string | null;
  /** Latest day to place an order and still have it before running out. */
  orderBy: string | null;
  leadDays: number;
  packSize: number | null;
  /** How many days one pack lasts. */
  packLastsDays: number | null;
  /** Packages it's used for: a box size, several, or "all". */
  usedFor: string;
}

export interface BurnReport {
  /** Days of history behind the main rate (the lookback, or fewer if the shop is newer). */
  windowDays: number;
  packagesPerWeek: number;
  packagesPerWeek90: number;
  /** Recent packages whose box size isn't known (no box on the order or its parts). */
  unknownBox: number;
  rows: BurnRow[];
}

const ymd = (d: Date) => d.toISOString().slice(0, 10);

export async function burnReport(now = new Date(), lookbackDays = 30): Promise<BurnReport> {
  const look = Math.min(365, Math.max(7, Math.round(lookbackDays)));
  const since90 = new Date(now.getTime() - Math.max(90, look) * DAY);
  const orders = await db.order.findMany({
    where: { digital: false, canceled: false, awaitingPayment: false, shipWith: null },
    select: { orderedAt: true, packageType: true, shipWith: true, packed: true, status: true, parts: { select: { part: { select: { packageType: true } } } } },
  });
  const first = orders.reduce<Date | null>((m, o) => (!m || o.orderedAt < m ? o.orderedAt : m), null);
  // Don't divide by days before the shop's first order.
  const span = (days: number) => Math.max(7, Math.min(days, first ? (now.getTime() - first.getTime()) / DAY : days));
  const w30 = span(look);
  const w90 = span(90);

  // Packages per box name, over each window.
  const recent = new Map<string, { d30: number; d90: number }>();
  let all30 = 0;
  let all90 = 0;
  let unknownBox = 0;
  // Open, not yet packed: their boxes are spoken for.
  const committed = new Map<string, number>();
  let committedAll = 0;
  for (const o of orders) {
    const box = boxForOrder(o);
    const key = box ? normBoxName(box) : "";
    if (!o.packed && o.status !== "SHIPPED") {
      committedAll++;
      if (key) committed.set(key, (committed.get(key) ?? 0) + 1);
    }
    if (o.orderedAt < since90 || o.orderedAt > now) continue;
    const in30 = o.orderedAt.getTime() >= now.getTime() - w30 * DAY;
    const in90 = o.orderedAt.getTime() >= now.getTime() - w90 * DAY;
    if (in90) all90++;
    if (in30) all30++;
    if (!key) {
      if (in30) unknownBox++;
      continue;
    }
    const r = recent.get(key) ?? { d30: 0, d90: 0 };
    if (in90) r.d90++;
    if (in30) r.d30++;
    recent.set(key, r);
  }

  // Orders with no known box still used *a* box: spread them over sizes in proportion,
  // so per-size rates aren't understated.
  const known30 = all30 - unknownBox;
  const scale30 = known30 > 0 ? all30 / known30 : 1;

  const perDay = (key: string | null) => {
    if (!key) return { d: all30 / w30, d90: all90 / w90 };
    const r = recent.get(key) ?? { d30: 0, d90: 0 };
    return { d: (r.d30 * scale30) / w30, d90: r.d90 / w90 };
  };

  const row = (
    base: Omit<BurnRow, "daysLeft" | "runsOutOn" | "orderBy" | "packLastsDays" | "perWeek" | "perWeek90">,
    unitsPerDay: number,
    unitsPerDay90: number,
  ): BurnRow => {
    const free = base.onHand - base.committed;
    const daysLeft = unitsPerDay > 0 ? Math.max(0, free / unitsPerDay) : free < 0 ? 0 : null;
    const runsOut = daysLeft != null ? new Date(now.getTime() + daysLeft * DAY) : null;
    const orderBy = runsOut ? new Date(runsOut.getTime() - (base.leadDays + SAFETY_DAYS) * DAY) : null;
    return {
      ...base,
      perWeek: unitsPerDay * 7,
      perWeek90: unitsPerDay90 * 7,
      daysLeft,
      runsOutOn: runsOut ? ymd(runsOut) : null,
      orderBy: orderBy ? ymd(orderBy < now ? now : orderBy) : null,
      packLastsDays: base.packSize && unitsPerDay > 0 ? base.packSize / unitsPerDay : null,
    };
  };

  const rows: BurnRow[] = [];
  for (const b of await db.box.findMany({ orderBy: { name: "asc" } })) {
    const key = normBoxName(b.name);
    const r = perDay(key);
    rows.push(
      row(
        {
          kind: "box",
          id: b.id,
          name: b.name,
          unit: "boxes",
          onHand: b.onHand,
          committed: committed.get(key) ?? 0,
          leadDays: b.leadDays ?? DEFAULT_LEAD,
          packSize: b.packSize ?? null,
          usedFor: b.name,
        },
        r.d,
        r.d90,
      ),
    );
  }
  for (const s of await db.supply.findMany({ orderBy: { name: "asc" } })) {
    const only = parseOnlyFor(s.onlyFor);
    const ppu = s.packagesPerUnit > 0 ? s.packagesPerUnit : 1;
    let d = 0;
    let d90 = 0;
    let pending = 0;
    if (only.length) {
      for (const k of only) {
        const r = perDay(k);
        d += r.d;
        d90 += r.d90;
        pending += committed.get(k) ?? 0;
      }
    } else {
      const r = perDay(null);
      d = r.d;
      d90 = r.d90;
      pending = committedAll;
    }
    rows.push(
      row(
        {
          kind: "supply",
          id: s.id,
          name: s.name,
          unit: s.unit || "units",
          onHand: s.onHand,
          committed: pending / ppu,
          leadDays: s.leadDays ?? DEFAULT_LEAD,
          packSize: s.packSize ?? null,
          usedFor: only.length ? (s.onlyFor ?? "") : "all packages",
        },
        d / ppu,
        d90 / ppu,
      ),
    );
  }

  return { windowDays: Math.round(w30), packagesPerWeek: (all30 / w30) * 7, packagesPerWeek90: (all90 / w90) * 7, unknownBox, rows };
}

/**
 * Packing a package uses its share of each matching supply (sign -1); un-packing
 * puts it back. With no known box, only the every-package supplies are used.
 */
export async function moveSupplies(tx: Tx, boxName: string | null, sign: 1 | -1) {
  const key = boxName ? normBoxName(boxName) : null;
  for (const s of await tx.supply.findMany()) {
    const only = parseOnlyFor(s.onlyFor);
    if (only.length && (!key || !only.includes(key))) continue;
    const ppu = s.packagesPerUnit > 0 ? s.packagesPerUnit : 1;
    await tx.supply.update({ where: { id: s.id }, data: { onHand: { increment: sign / ppu } } });
  }
}
