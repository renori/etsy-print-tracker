import type { FastifyInstance, FastifyReply } from "fastify";
import ExcelJS from "exceljs";
import { db } from "../lib/db.js";
import { unmatchedRefunds } from "../lib/financials.js";
import { etsyStatement, type EtsyStatement } from "../lib/etsyStatement.js";

/**
 * Tax-time exports for one tax year: an Excel workbook (Summary, Expenses,
 * Mileage, Sales by month) and plain CSVs for tax software or an accountant.
 *
 * Which year a row belongs to:
 *  - expenses: their Tax year field (blank = the year of the date), so
 *    amortization booked for later years lands in those years;
 *  - mileage: the trip date;
 *  - Etsy money: the date Etsy booked it in your payment account ledger, the
 *    same numbers as Shop Manager › Finances. Per-order figures in the tracker
 *    are only used for the "Etsy vs tracker" reconciliation.
 */

const EXACT_LABEL = new Set(["etsy", "batch", "manual"]);
const isExactLabel = (source: string | null) => source == null || EXACT_LABEL.has(source);
const round = (n: number) => Math.round(n * 100) / 100;
const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

async function yearData(year: number) {
  const start = new Date(year, 0, 1);
  const end = new Date(year + 1, 0, 1);
  const [expenses, trips, orders] = await Promise.all([
    db.expense.findMany({ where: { taxYear: year }, orderBy: [{ date: "asc" }, { item: "asc" }] }),
    db.mileageEntry.findMany({ where: { date: { gte: start, lt: end } }, orderBy: { date: "asc" } }),
    db.order.findMany({ where: { orderedAt: { gte: start, lt: end }, etsyGross: { not: null } }, orderBy: { orderedAt: "asc" } }),
  ]);

  const etsy = await etsyStatement(start, end);
  const hasLedger = etsy.saleCount > 0 || etsy.labelCount > 0;
  // Labels bought on Etsy are already in Etsy's shipping-label total; logged again as an expense they'd count twice.
  const isEtsyLabel = (e: (typeof expenses)[number]) => hasLedger && /etsy/i.test(e.vendor ?? "") && /ship|label|postage/i.test(`${e.category} ${e.item} ${e.scheduleCLine}`);
  const etsyLabelExpenses = expenses.filter((e) => e.deductible && isEtsyLabel(e));
  const deductible = expenses.filter((e) => e.deductible && !isEtsyLabel(e));
  const byLine = new Map<string, { total: number; count: number }>();
  for (const e of deductible) {
    const k = e.scheduleCLine?.trim() || "Unassigned (set a Schedule C line)";
    const g = byLine.get(k) ?? { total: 0, count: 0 };
    byLine.set(k, { total: g.total + e.cost, count: g.count + 1 });
  }

  const months = MONTHS.map((name) => ({ name, orders: 0, gross: 0, refunds: 0, tax: 0, fees: 0, labelExact: 0, labelEstimated: 0, earnings: 0 }));
  for (const o of orders) {
    const m = months[o.orderedAt.getMonth()];
    m.orders++;
    m.gross += o.etsyGross ?? 0;
    m.refunds += o.refunded ?? 0;
    m.tax += o.salesTax ?? 0;
    m.fees += o.etsyFees ?? 0;
    m.earnings += o.etsyEarnings ?? 0;
    if (o.labelCost && !o.digital) {
      if (isExactLabel(o.labelCostSource)) m.labelExact += o.labelCost;
      else m.labelEstimated += o.labelCost;
    }
  }
  // Refunds Etsy recorded that couldn't be tied to an order still reduce the month's income.
  for (const u of await unmatchedRefunds(start, end)) {
    const m = months[u.at.getMonth()];
    m.refunds += u.amount;
    m.earnings -= u.amount;
  }
  const sum = <K extends keyof (typeof months)[number]>(k: K) => round(months.reduce((s, m) => s + (m[k] as number), 0));

  const etsyMonths = await Promise.all(MONTHS.map((name, i) => etsyStatement(new Date(year, i, 1), new Date(year, i + 1, 1)).then((st) => ({ name, st }))));
  const packages = orders.filter((o) => !o.digital && !o.canceled && !o.shipWith).length;

  return {
    year,
    expenses,
    trips,
    lines: [...byLine].map(([line, g]) => ({ line, total: round(g.total), count: g.count })).sort((a, b) => a.line.localeCompare(b.line)),
    deductibleTotal: round(deductible.reduce((s, e) => s + e.cost, 0)),
    etsy,
    hasLedger,
    etsyMonths,
    packages,
    etsyLabelExpenses,
    nonDeductibleTotal: round(expenses.filter((e) => !e.deductible).reduce((s, e) => s + e.cost, 0)),
    miles: round(trips.reduce((s, t) => s + t.miles, 0)),
    mileageDeduction: round(trips.reduce((s, t) => s + t.miles * t.ratePerMile, 0)),
    months,
    sales: {
      orders: orders.length,
      gross: sum("gross"),
      refunds: sum("refunds"),
      tax: sum("tax"),
      fees: sum("fees"),
      earnings: sum("earnings"),
      labelExact: sum("labelExact"),
      labelEstimated: sum("labelEstimated"),
    },
  };
}

type YearData = Awaited<ReturnType<typeof yearData>>;

const money = (n: number) => `$${Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** Etsy's own totals next to what the tracker adds up from its orders, and why they differ. */
function reconcile(d: YearData) {
  const st: EtsyStatement = d.etsy;
  const L = (k: string) => st.lines.find((l) => l.key === k) ?? { amount: 0, credits: 0, net: 0, count: 0 };
  const labelsTracker = round(d.sales.labelExact + d.sales.labelEstimated);
  const etsyLabelExp = round(d.etsyLabelExpenses.reduce((n, e) => n + e.cost, 0));
  const notTied = round(-(L("listing").net + L("shareSave").net + L("setup").net + L("ads").net + L("subscription").net));
  const rows = [
    {
      item: "Sales (what buyers paid, incl. shipping and tax)",
      etsy: L("sales").amount,
      tracker: d.sales.gross,
      why:
        L("sales").count !== d.sales.orders
          ? `Etsy has ${L("sales").count} payments, the tracker ${d.sales.orders} orders: an order removed from the tracker (Remove order) or paid in a different month/year than it was placed.`
          : "Same orders; small differences come from payments booked a day apart at the year's edges.",
    },
    {
      item: "Refunds to buyers",
      etsy: -L("refunds").net,
      tracker: d.sales.refunds,
      why: "Usually the same order as the sales difference (a refunded order no longer in the tracker), or a refund Etsy booked that couldn't be matched to an order.",
    },
    {
      item: "Sales tax / VAT remitted by Etsy (net of tax refunded)",
      etsy: -L("taxes").net,
      tracker: d.sales.tax,
      why: "Etsy also counts VAT on international orders and small buyer fees here; the tracker takes tax from each order.",
    },
    {
      item: "Etsy fees and marketing",
      etsy: -(st.totals.fees + st.totals.marketing),
      tracker: d.sales.fees,
      why: `Charges not tied to one order aren't in per-order fees: listing renewals, Etsy Ads, the set-up fee, minus Share & Save credits (${money(notTied)} net this year).`,
    },
    {
      item: "Shipping labels",
      etsy: -st.totals.shipping,
      tracker: round(labelsTracker + etsyLabelExp),
      why:
        `Etsy charged ${st.labelCount} labels; the tracker has ${d.packages} packages. Per-order label costs include estimates (${money(d.sales.labelEstimated)}) and values imported from your old sheet; ` +
        `Etsy also charges labels bought for replacements${etsyLabelExp ? ` (you logged ${money(etsyLabelExp)} of those as expenses too)` : ""}. Labels bought on Pirate Ship aren't in Etsy's total at all.`,
    },
  ].map((r) => ({ ...r, etsy: round(r.etsy), tracker: round(r.tracker), diff: round(r.tracker - r.etsy) }));
  const trackerNet = round(d.sales.earnings - labelsTracker);
  return { rows, etsyNet: st.netProfit, trackerNet, diff: round(trackerNet - st.netProfit) };
}

// ---------- CSV ----------

const cell = (v: unknown) => {
  if (v == null) return "";
  const s = typeof v === "number" ? String(round(v)) : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const csv = (header: string[], rows: unknown[][]) => "﻿" + [header, ...rows].map((r) => r.map(cell).join(",")).join("\r\n") + "\r\n";

function sendFile(reply: FastifyReply, name: string, type: string, body: string | Buffer) {
  return reply.header("Content-Type", type).header("Content-Disposition", `attachment; filename="${name}"`).send(body);
}

const expenseCsv = (d: YearData) =>
  csv(
    ["Date", "Item", "Vendor", "Category", "Schedule C line", "Amount", "Deductible", "Paid with", "Order / invoice #", "Notes"],
    d.expenses.map((e) => [ymd(e.date), e.item, e.vendor, e.category, e.scheduleCLine, e.cost, e.deductible ? "Yes" : "No", e.paidWith, e.invoiceRef, e.notes]),
  );

const mileageCsv = (d: YearData) =>
  csv(
    ["Date", "Destination", "Business purpose", "Miles", "Rate per mile", "Deduction"],
    d.trips.map((t) => [ymd(t.date), t.destination, t.purpose, t.miles, t.ratePerMile, t.miles * t.ratePerMile]),
  );

// ---------- Excel ----------

const MONEY = '"$"#,##0.00';
const BOLD = { bold: true };

function sheet(wb: ExcelJS.Workbook, name: string, columns: { header: string; key: string; width: number; money?: boolean }[]) {
  const ws = wb.addWorksheet(name, { views: [{ state: "frozen", ySplit: 1 }] });
  ws.columns = columns.map((c) => ({ header: c.header, key: c.key, width: c.width, style: c.money ? { numFmt: MONEY } : {} }));
  ws.getRow(1).font = BOLD;
  ws.getRow(1).fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFEDEDED" } };
  return ws;
}

function totalRow(ws: ExcelJS.Worksheet, label: string, values: Record<string, number>) {
  const r = ws.addRow({ ...values });
  r.getCell(1).value = label;
  r.font = BOLD;
  r.border = { top: { style: "thin" } };
}

async function workbook(d: YearData): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = "Print Tracker";
  wb.created = new Date();

  // Summary
  const s = wb.addWorksheet("Summary");
  s.columns = [{ width: 72 }, { width: 16 }, { width: 12 }, { width: 14 }];
  const title = s.addRow([`Tax year ${d.year}: business summary`]);
  title.font = { bold: true, size: 14 };
  s.addRow([`Exported ${new Date().toLocaleString()} from Print Tracker. Check against Etsy's 1099-K and your receipts before filing.`]).font = {
    italic: true,
    color: { argb: "FF666666" },
  };
  const section = (name: string) => {
    s.addRow([]);
    s.addRow([name]).font = { bold: true, size: 12 };
  };
  const note = (text: string) => {
    s.addRow([text]).font = { italic: true, color: { argb: "FF666666" } };
  };
  const line = (label: string, amount: number | null, extra?: string | number, opts: { bold?: boolean } = {}) => {
    const r = s.addRow([label, amount, extra ?? null]);
    r.getCell(2).numFmt = MONEY;
    if (opts.bold) r.font = BOLD;
  };

  if (d.hasLedger) {
    const st = d.etsy;
    section("Etsy: from Etsy's own records (matches Shop Manager › Finances)");
    s.addRow(["", "Charges / sales", "Credits", "Net"]).font = BOLD;
    const GROUPS: [string, keyof typeof st.totals][] = [["Sales", "sales"], ["Fees", "fees"], ["Marketing", "marketing"], ["Shipping", "shipping"]];
    for (const [name, g] of GROUPS) {
      const r = s.addRow([name, null, null, st.totals[g]]);
      r.font = BOLD;
      r.getCell(4).numFmt = MONEY;
      for (const l of st.lines.filter((x) => x.group === g)) {
        const row = s.addRow([`    ${l.label}${l.key === "sales" ? ` (${l.count})` : ""}`, l.amount, l.credits || null, l.net]);
        for (const c of [2, 3, 4]) row.getCell(c).numFmt = MONEY;
      }
    }
    const np = s.addRow(["Net profit on Etsy", null, null, st.netProfit]);
    np.font = { bold: true, size: 12 };
    np.getCell(4).numFmt = MONEY;
    if (st.ledgerStarts && new Date(st.ledgerStarts) > new Date(d.year, 0, 1))
      note(`Etsy's records in the tracker start ${ymd(new Date(st.ledgerStarts))}; anything earlier this year isn't included.`);
    for (const o of st.other) note(`Not in any group above: ${o.type} × ${o.count} = ${money(o.amount)}${o.amount < 0 ? " charged" : " credited"}. Check where it belongs.`);

    section("Schedule C: the Etsy part");
    line("Line 1  Gross receipts (sales, less sales tax Etsy collected and paid over)", st.scheduleC.grossReceipts);
    line("Line 2  Returns and allowances (refunds, less the sales tax refunded)", st.scheduleC.returns);
    line("Line 8  Advertising (Etsy Ads, Offsite Ads)", st.scheduleC.advertising);
    line("Line 10 Commissions and fees (Etsy fees, less Share & Save credits)", st.scheduleC.commissionsAndFees);
    line("Postage: Etsy shipping labels (add to Line 27a shipping & postage below)", st.scheduleC.postage);
    note("Labels bought outside Etsy (e.g. Pirate Ship) aren't in Etsy's records: add those as Shipping expenses.");
    note("See the \"Etsy vs tracker\" tab for how this compares with the tracker's per-order numbers.");
  } else {
    section("Etsy sales (from the tracker's orders; connect Etsy for exact figures)");
    line("Orders", null, d.sales.orders);
    line("Gross sales (what buyers paid, incl. shipping and tax)", d.sales.gross);
    line("Refunds to buyers (Schedule C line 2, returns & allowances)", d.sales.refunds);
    line("Sales tax (collected and paid over by Etsy)", d.sales.tax);
    line("Etsy fees (per order: transaction, processing, offsite ads)", d.sales.fees);
    line("Shipping labels on orders: exact", d.sales.labelExact);
    if (d.sales.labelEstimated) line("Shipping labels on orders: estimated, check against Pirate Ship / Etsy", d.sales.labelEstimated);
    line("Etsy earnings after fees, tax and refunds", d.sales.earnings, undefined, { bold: true });
  }

  section("Deductible expenses by Schedule C line");
  s.addRow(["Line", "Amount", "Items"]).font = BOLD;
  for (const l of d.lines) line(l.line, l.total, l.count);
  line("Total deductible expenses", d.deductibleTotal, d.lines.reduce((n, l) => n + l.count, 0), { bold: true });
  if (d.nonDeductibleTotal) line("Not deductible (listed in Expenses, not in the total above)", d.nonDeductibleTotal);
  if (d.etsyLabelExpenses.length) {
    line(
      "Etsy labels also logged as expenses: left out, already in Etsy's label total",
      round(d.etsyLabelExpenses.reduce((n, e) => n + e.cost, 0)),
      d.etsyLabelExpenses.length,
    );
    for (const e of d.etsyLabelExpenses) note(`    ${ymd(e.date)}  ${e.item}`);
  }

  section("Vehicle: standard mileage");
  line("Business miles", null, d.miles);
  line("Mileage deduction (IRS standard rate for each trip's date)", d.mileageDeduction, undefined, { bold: true });

  // Expenses
  const e = sheet(wb, "Expenses", [
    { header: "Date", key: "date", width: 12 },
    { header: "Item", key: "item", width: 48 },
    { header: "Vendor", key: "vendor", width: 18 },
    { header: "Category", key: "category", width: 16 },
    { header: "Schedule C line", key: "line", width: 40 },
    { header: "Amount", key: "cost", width: 12, money: true },
    { header: "Deductible", key: "deductible", width: 11 },
    { header: "Paid with", key: "paidWith", width: 22 },
    { header: "Order / invoice #", key: "ref", width: 22 },
    { header: "Notes", key: "notes", width: 40 },
  ]);
  for (const x of d.expenses)
    e.addRow({
      date: ymd(x.date),
      item: x.item,
      vendor: x.vendor,
      category: x.category,
      line: x.scheduleCLine,
      cost: x.cost,
      deductible: x.deductible ? "Yes" : "No",
      paidWith: x.paidWith,
      ref: x.invoiceRef,
      notes: x.notes,
    });
  if (d.expenses.length) e.autoFilter = { from: "A1", to: `J${d.expenses.length + 1}` };
  totalRow(e, "Total (all)", { cost: round(d.expenses.reduce((n, x) => n + x.cost, 0)) });

  // Mileage
  const m = sheet(wb, "Mileage", [
    { header: "Date", key: "date", width: 12 },
    { header: "Destination", key: "destination", width: 34 },
    { header: "Business purpose", key: "purpose", width: 40 },
    { header: "Miles", key: "miles", width: 9 },
    { header: "Rate per mile", key: "rate", width: 13, money: true },
    { header: "Deduction", key: "deduction", width: 12, money: true },
  ]);
  for (const t of d.trips)
    m.addRow({ date: ymd(t.date), destination: t.destination, purpose: t.purpose, miles: t.miles, rate: t.ratePerMile, deduction: round(t.miles * t.ratePerMile) });
  totalRow(m, "Total", { miles: d.miles, deduction: d.mileageDeduction });

  if (d.hasLedger) {
    // Etsy by month (ledger)
    const em = sheet(wb, "Etsy by month", [
      { header: "Month", key: "name", width: 10 },
      { header: "Sales", key: "sales", width: 13, money: true },
      { header: "Refunds", key: "refunds", width: 12, money: true },
      { header: "Taxes remitted", key: "taxes", width: 14, money: true },
      { header: "Fees", key: "fees", width: 12, money: true },
      { header: "Marketing", key: "marketing", width: 12, money: true },
      { header: "Shipping labels", key: "shipping", width: 15, money: true },
      { header: "Net profit", key: "net", width: 13, money: true },
    ]);
    const val = (st: EtsyStatement, k: string) => st.lines.find((l) => l.key === k)?.net ?? 0;
    for (const { name, st } of d.etsyMonths)
      em.addRow({ name, sales: val(st, "sales"), refunds: val(st, "refunds"), taxes: val(st, "taxes"), fees: st.totals.fees, marketing: st.totals.marketing, shipping: st.totals.shipping, net: st.netProfit });
    totalRow(em, "Total", {
      sales: val(d.etsy, "sales"),
      refunds: val(d.etsy, "refunds"),
      taxes: val(d.etsy, "taxes"),
      fees: d.etsy.totals.fees,
      marketing: d.etsy.totals.marketing,
      shipping: d.etsy.totals.shipping,
      net: d.etsy.netProfit,
    });

    // Etsy vs tracker
    const rc = reconcile(d);
    const rs = sheet(wb, "Etsy vs tracker", [
      { header: "Item", key: "item", width: 48 },
      { header: "Etsy", key: "etsy", width: 13, money: true },
      { header: "Tracker (orders)", key: "tracker", width: 16, money: true },
      { header: "Difference", key: "diff", width: 13, money: true },
      { header: "Why", key: "why", width: 100 },
    ]);
    for (const r of rc.rows) rs.addRow(r).alignment = { wrapText: true, vertical: "top" };
    totalRow(rs, "Net profit", { etsy: rc.etsyNet, tracker: rc.trackerNet, diff: rc.diff });
    rs.addRow([]);
    rs.addRow(["The Summary uses Etsy's numbers. The tracker's per-order figures are estimates for pricing and day-to-day profit."]).font = { italic: true, color: { argb: "FF666666" } };
  } else {
    const sm = sheet(wb, "Sales by month", [
      { header: "Month", key: "name", width: 10 },
      { header: "Orders", key: "orders", width: 9 },
      { header: "Gross sales", key: "gross", width: 13, money: true },
      { header: "Refunds", key: "refunds", width: 11, money: true },
      { header: "Sales tax", key: "tax", width: 12, money: true },
      { header: "Etsy fees", key: "fees", width: 12, money: true },
      { header: "Labels (exact)", key: "labelExact", width: 14, money: true },
      { header: "Labels (estimated)", key: "labelEstimated", width: 17, money: true },
      { header: "Earnings", key: "earnings", width: 12, money: true },
    ]);
    for (const x of d.months) sm.addRow({ ...x, gross: round(x.gross), refunds: round(x.refunds), tax: round(x.tax), fees: round(x.fees), labelExact: round(x.labelExact), labelEstimated: round(x.labelEstimated), earnings: round(x.earnings) });
    totalRow(sm, "Total", { orders: d.sales.orders, gross: d.sales.gross, refunds: d.sales.refunds, tax: d.sales.tax, fees: d.sales.fees, labelExact: d.sales.labelExact, labelEstimated: d.sales.labelEstimated, earnings: d.sales.earnings });
  }

  return Buffer.from(await wb.xlsx.writeBuffer());
}

// ---------- routes ----------

const yearParam = (raw: string) => {
  const y = Number(raw);
  if (!Number.isInteger(y) || y < 2000 || y > 2100) throw Object.assign(new Error("Pick a tax year like 2026"), { statusCode: 400 });
  return y;
};

export default async function taxExportRoutes(app: FastifyInstance) {
  /** Years that have anything to export, newest first, with a summary for each. */
  app.get("/tax-export/years", async () => {
    const [exp, trips, orders] = await Promise.all([
      db.expense.findMany({ select: { taxYear: true } }),
      db.mileageEntry.findMany({ select: { date: true } }),
      db.order.findMany({ where: { etsyGross: { not: null } }, select: { orderedAt: true } }),
    ]);
    const years = [...new Set([...exp.map((e) => e.taxYear), ...trips.map((t) => t.date.getFullYear()), ...orders.map((o) => o.orderedAt.getFullYear())])]
      .filter((y) => y >= 2000 && y <= 2100)
      .sort((a, b) => b - a);
    return Promise.all(
      years.map(async (y) => {
        const d = await yearData(y);
        return {
          year: y,
          expenses: d.expenses.length,
          deductibleTotal: d.deductibleTotal,
          trips: d.trips.length,
          miles: d.miles,
          mileageDeduction: d.mileageDeduction,
          orders: d.hasLedger ? d.etsy.saleCount : d.sales.orders,
          gross: d.hasLedger ? (d.etsy.lines.find((l) => l.key === "sales")?.amount ?? 0) : d.sales.gross,
          fees: d.hasLedger ? round(-(d.etsy.totals.fees + d.etsy.totals.marketing)) : d.sales.fees,
          etsyNet: d.hasLedger ? d.etsy.netProfit : null,
          reconcile: d.hasLedger ? reconcile(d) : null,
          etsyLabelExpenses: round(d.etsyLabelExpenses.reduce((n, e) => n + e.cost, 0)),
        };
      }),
    );
  });

  app.get("/tax-export/:year/workbook.xlsx", async (req, reply) => {
    const d = await yearData(yearParam((req.params as { year: string }).year));
    return sendFile(reply, `print-shop-taxes-${d.year}.xlsx`, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", await workbook(d));
  });

  app.get("/tax-export/:year/expenses.csv", async (req, reply) => {
    const d = await yearData(yearParam((req.params as { year: string }).year));
    return sendFile(reply, `expenses-${d.year}.csv`, "text/csv; charset=utf-8", expenseCsv(d));
  });

  app.get("/tax-export/:year/mileage.csv", async (req, reply) => {
    const d = await yearData(yearParam((req.params as { year: string }).year));
    return sendFile(reply, `mileage-${d.year}.csv`, "text/csv; charset=utf-8", mileageCsv(d));
  });
}
