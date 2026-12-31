import { stockReport } from "../etsy/stock.js";
import type { FastifyInstance } from "fastify";
import { db } from "../lib/db.js";
import { ORDER_STATUS } from "../lib/constants.js";
import { boxForOrder, normBoxName } from "../lib/boxes.js";
import { burnReport } from "../lib/supplies.js";
import { printedStockReport } from "../scheduler/queue.js";
import { isEtsyConnected } from "../etsy/client.js";
import { unmappedSales } from "../lib/orderLines.js";
import { unmatchedRefunds } from "../lib/financials.js";

const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const addDays = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);

function totals(orders: { etsyGross: number | null; netProfit: number | null }[]) {
  return {
    count: orders.length,
    gross: orders.reduce((s, o) => s + (o.etsyGross ?? 0), 0),
    net: orders.reduce((s, o) => s + (o.netProfit ?? 0), 0),
  };
}

/** Schedule C line 13 (depreciation / Section 179): equipment and software bought for the business. */
const isCapital = (e: { scheduleCLine: string | null }) => /depreciation|section 179|sec\.? 179|line 13\b/i.test(e.scheduleCLine ?? "");

/**
 * The whole business, not order by order: Etsy earnings (after fees and
 * tax) − order labels − deductible expenses − mileage deduction. Per-order
 * production estimates are left out: actual filament/boxes/supplies are in
 * expenses already, and they include your own labor.
 */
function businessProfit(
  orders: { etsyEarnings: number | null; labelCost: number | null; refunded?: number | null }[],
  expenses: { cost: number; deductible: boolean; scheduleCLine: string | null }[],
  mileageDeduction: number,
  shopRefunds = 0,
) {
  // Order earnings are already net of their refunds; refunds not tied to an order come off here.
  const earnings = orders.reduce((s, o) => s + (o.etsyEarnings ?? 0), 0) - shopRefunds;
  const refunds = orders.reduce((s, o) => s + (o.refunded ?? 0), 0) + shopRefunds;
  const labels = orders.reduce((s, o) => s + (o.etsyEarnings != null ? (o.labelCost ?? 0) : 0), 0);
  const deductible = expenses.filter((e) => e.deductible);
  const capital = deductible.filter(isCapital).reduce((s, e) => s + e.cost, 0);
  const otherExpenses = deductible.filter((e) => !isCapital(e)).reduce((s, e) => s + e.cost, 0);
  const beforeCapital = earnings - labels - otherExpenses - mileageDeduction;
  const r = (n: number) => Math.round(n * 100) / 100;
  return { earnings: r(earnings), refunds: r(refunds), labels: r(labels), expenses: r(otherExpenses), capital: r(capital), mileage: r(mileageDeduction), beforeCapital: r(beforeCapital), profit: r(beforeCapital - capital) };
}

/** Everything the home dashboard shows, in one request. */
export default async function summaryRoutes(app: FastifyInstance) {
  app.get("/summary", async () => {
    const now = new Date();
    const today = startOfDay(now);
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
    const lastMonthStart = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const yearStart = new Date(now.getFullYear(), 0, 1);
    // Upper bound for "this month" / "so far": anything dated after this month isn't spent yet (or has a typo'd date).
    const nextMonthStart = new Date(now.getFullYear(), now.getMonth() + 1, 1);

    const [queue, orders, boxes, stock, expenses, trips, replacements, etsyConnected, lastLedger, unmapped] = await Promise.all([
      db.plateQueueEntry.findMany({ where: { done: false }, include: { printer: true }, orderBy: { plannedStart: "asc" } }),
      db.order.findMany({ include: { parts: { include: { part: true } } } }),
      db.box.findMany(),
      printedStockReport(),
      db.expense.findMany({ where: { date: { gte: lastMonthStart < yearStart ? lastMonthStart : yearStart, lt: nextMonthStart } } }),
      db.mileageEntry.findMany({ where: { date: { gte: yearStart, lt: nextMonthStart } } }),
      db.replacement.count({ where: { shipped: false } }),
      isEtsyConnected(),
      db.etsyLedgerEntry.findFirst({ orderBy: { createdAt: "desc" } }),
      unmappedSales(),
    ]);

    // ---- printers ----
    const printing = queue
      .filter((q) => q.started)
      .map((q) => ({
        id: q.id,
        label: q.label,
        printer: q.printer?.name ?? null,
        finishAt: q.plannedFinish,
        minutesLeft: Math.round((q.plannedFinish.getTime() - now.getTime()) / 60_000),
      }));
    const upNext = queue
      .filter((q) => !q.started)
      .slice(0, 3)
      .map((q) => ({ id: q.id, label: q.label, printer: q.printer?.name ?? null, startAt: q.plannedStart, minutes: q.printMinutes }));
    const queuedMinutes = queue.filter((q) => !q.started).reduce((s, q) => s + q.printMinutes, 0);

    // ---- orders ----
    const open = orders.filter((o) => o.status !== ORDER_STATUS.SHIPPED);
    const unpacked = open.filter((o) => !o.packed);
    const due = (o: (typeof open)[number]) => o.etsyShipBy ?? o.shipTarget;
    const shipSoon = unpacked
      .filter((o) => due(o) && due(o)! < addDays(today, 3))
      .sort((a, b) => due(a)!.getTime() - due(b)!.getTime())
      .slice(0, 6)
      .map((o) => {
        const d = startOfDay(due(o)!);
        return {
          id: o.id,
          etsyOrderId: o.etsyOrderId,
          buyerName: o.buyerName,
          dueAt: d,
          urgency: d < today ? "overdue" : d.getTime() === today.getTime() ? "today" : d.getTime() === addDays(today, 1).getTime() ? "tomorrow" : "soon",
          ready: o.status === ORDER_STATUS.READY_FROM_STOCK || o.status === ORDER_STATUS.READY_LABEL_BOUGHT,
        };
      });

    // ---- boxes: what the unpacked orders need vs what's on the shelf ----
    const needByBox = new Map<string, { name: string; need: number }>();
    for (const o of unpacked) {
      const b = boxForOrder(o);
      if (!b) continue;
      const k = normBoxName(b);
      needByBox.set(k, { name: b, need: (needByBox.get(k)?.need ?? 0) + 1 });
    }
    const boxAlerts = boxes
      .map((b) => {
        const need = needByBox.get(normBoxName(b.name))?.need ?? 0;
        return { name: b.name, onHand: b.onHand, need, reorderAt: b.reorderAt, short: need > b.onHand, low: b.reorderAt != null && b.onHand <= b.reorderAt };
      })
      .filter((b) => b.short || b.low);

    // ---- supplies: anything to reorder within the next 2 days at the current burn rate ----
    const soon = new Date(now.getTime() + 2 * 86_400_000).toISOString().slice(0, 10);
    const flagged = new Set(boxAlerts.map((b) => normBoxName(b.name)));
    const supplyAlerts = (await burnReport(now)).rows
      .filter((r) => r.perWeek > 0 && r.orderBy && r.orderBy <= soon && !(r.kind === "box" && flagged.has(normBoxName(r.name))))
      .map((r) => ({ name: r.name, unit: r.unit, kind: r.kind, onHand: r.onHand, runsOutOn: r.runsOutOn, orderBy: r.orderBy }));

    // ---- money ----
    const shipped = orders.filter((o) => o.status === ORDER_STATUS.SHIPPED && o.shippedAt);
    const inRange = (d: Date | null, from: Date, to?: Date) => !!d && d >= from && (!to || d < to);
    const exp = (from: Date, to?: Date) => expenses.filter((e) => inRange(e.date, from, to)).reduce((s, e) => s + e.cost, 0);
    const miles = trips.reduce((s, t) => s + t.miles, 0);

    return {
      generatedAt: now,
      printers: { printing, upNext, queuedMinutes },
      orders: {
        open: open.length,
        needsPrinting: open.filter((o) => o.status === ORDER_STATUS.NEEDS_PRINTING || o.status === ORDER_STATUS.PRINTING).length,
        readyToPack: unpacked.filter((o) => o.status === ORDER_STATUS.READY_FROM_STOCK || o.status === ORDER_STATUS.READY_LABEL_BOUGHT).length,
        packed: open.filter((o) => o.packed).length,
        handled: open.filter((o) => o.packed && o.labelBought).length,
        replacementsOpen: replacements,
        unlinked: new Set(unmapped.flatMap((g) => g.orders.filter((o) => !o.packed && !o.linked).map((o) => o.id))).size,
        shipSoon,
      },
      stock: {
        toPrint: stock.filter((s) => s.stillToPrint > 0).map((s) => ({ name: s.part.name, count: s.stillToPrint })),
        boxAlerts,
        supplyAlerts,
        etsyStock: await etsyStockAlerts(),
      },
      money: {
        thisMonth: { ...totals(shipped.filter((o) => inRange(o.shippedAt, monthStart))), expenses: exp(monthStart) },
        lastMonth: { ...totals(shipped.filter((o) => inRange(o.shippedAt, lastMonthStart, monthStart))), expenses: exp(lastMonthStart, monthStart) },
        yearToDate: {
          ...totals(shipped.filter((o) => inRange(o.shippedAt, yearStart))),
          expenses: exp(yearStart),
          miles,
          mileageDeduction: trips.reduce((s, t) => s + t.miles * t.ratePerMile, 0),
          business: businessProfit(
            shipped.filter((o) => inRange(o.shippedAt, yearStart)),
            expenses.filter((e) => inRange(e.date, yearStart)),
            trips.reduce((s, t) => s + t.miles * t.ratePerMile, 0),
            (await unmatchedRefunds(yearStart, nextMonthStart)).reduce((s, x) => s + x.amount, 0),
          ),
        },
      },
      recentShipped: shipped
        .sort((a, b) => b.shippedAt!.getTime() - a.shippedAt!.getTime())
        .slice(0, 5)
        .map((o) => ({ id: o.id, etsyOrderId: o.etsyOrderId, buyerName: o.buyerName, shippedAt: o.shippedAt, net: o.netProfit, items: o.itemsRaw })),
      etsy: { connected: etsyConnected, lastLedgerAt: lastLedger?.createdAt ?? null },
    };
  });
}

/** Etsy listings about to sell out or needing a quantity change (Etsy Stock). Never breaks the summary. */
async function etsyStockAlerts() {
  try {
    const r = await stockReport();
    if (!r.readAt) return null;
    return {
      ...r.alerts,
      sellingOutNames: r.options
        .filter((o) => o.rule !== "digital" && o.rule !== "retired" && o.current != null && (o.current === 0 || (o.daysLeft != null && o.daysLeft < 3)))
        .slice(0, 4)
        .map((o) => `${shortTitle(o.title)}${o.combo.length ? ` (${o.label})` : ""}`),
    };
  } catch {
    return null;
  }
}

/** A listing title cut to its first words (before a "," or "|" where there is one), never mid-word. */
function shortTitle(t: string, max = 36) {
  const head = t.split(/\s*[|,]\s*/)[0];
  if (head.length <= max) return head;
  const cut = head.slice(0, max);
  return `${cut.slice(0, cut.lastIndexOf(" ") > 15 ? cut.lastIndexOf(" ") : max)}…`;
}
