import { db } from "./db.js";
import { boxForOrder } from "./boxes.js";
import { estimateLabel, pastLabels, type PastLabel } from "./financials.js";
import type { ExportQuote } from "./exportRate.js";
import { parseLines } from "./orderLines.js";

/**
 * What an open order should earn, before Etsy settles it:
 *
 *   net = sale total − sales tax − Etsy fees − shipping label − production
 *
 * Etsy fees use Etsy's standard US schedule (6.5% transaction fee on what the
 * buyer paid excluding tax, 3% + $0.25 payment processing on the full total,
 * $0.20 listing renewal per item sold), scaled by how your completed orders'
 * real fees compared to that formula (which picks up offsite ads, currency
 * conversion and regulatory fees). Labels use the order's typed or synced
 * cost, its Simple Export quote abroad, or the usual label estimate.
 */

const TRANSACTION = 0.065;
const PROCESSING = 0.03;
const PROCESSING_FIXED = 0.25;
const RENEWAL_PER_ITEM = 0.2;

const round = (n: number) => Math.round(n * 100) / 100;
const median = (xs: number[]) => {
  const v = [...xs].sort((a, b) => a - b);
  return v.length ? (v.length % 2 ? v[(v.length - 1) / 2] : (v[v.length / 2 - 1] + v[v.length / 2]) / 2) : null;
};

export function feeFormula(total: number, tax: number, items: number) {
  return (total - tax) * TRANSACTION + total * PROCESSING + PROCESSING_FIXED + RENEWAL_PER_ITEM * Math.max(1, items);
}

const itemCount = (o: { etsyLines: string | null; parts: { quantity: number }[] }) =>
  parseLines(o.etsyLines).reduce((n, l) => n + l.quantity, 0) || o.parts.reduce((n, p) => n + p.quantity, 0) || 1;

export interface SaleEstimate {
  total: number;
  tax: number;
  fees: number;
  label: number | null;
  labelFrom: string;
  production: number | null;
  net: number | null;
  /** What's missing that would make it exact, e.g. "no parts linked". */
  gaps: string[];
}

/** Loaded once per request: past labels, and how real Etsy fees compare to the formula. */
export async function saleEstimateContext() {
  const [past, recent] = await Promise.all([
    pastLabels(),
    db.order.findMany({
      where: { status: "SHIPPED", etsyFees: { gt: 0 }, orderTotal: { gt: 0 } },
      select: { etsyFees: true, orderTotal: true, salesTax: true, etsyLines: true, parts: { select: { quantity: true } } },
      orderBy: { orderedAt: "desc" },
      take: 60,
    }),
  ]);
  const ratios = recent.map((o) => o.etsyFees! / feeFormula(o.orderTotal!, o.salesTax ?? 0, itemCount(o))).filter((r) => Number.isFinite(r) && r > 0);
  const feeScale = ratios.length >= 5 ? Math.min(2, Math.max(0.7, median(ratios)!)) : 1;
  return { past, feeScale, feeSamples: ratios.length };
}

type EstimateOrder = {
  status: string;
  digital: boolean;
  orderTotal: number | null;
  salesTax: number | null;
  shippingPaid: number | null;
  shipCountry: string | null;
  packageType: string | null;
  labelCost: number | null;
  labelCostSource: string | null;
  shipWith?: string | null;
  etsyLines: string | null;
  parts: { quantity: number; part?: { cost: number; packageType: string | null } | null }[];
};

export function estimateSale(o: EstimateOrder, ctx: { past: PastLabel[]; feeScale: number }, exportQuote: ExportQuote | null): SaleEstimate | null {
  if (o.status === "SHIPPED" || o.orderTotal == null) return null;
  const gaps: string[] = [];
  const total = o.orderTotal;
  const tax = o.salesTax ?? 0;
  const fees = round(feeFormula(total, tax, itemCount(o)) * ctx.feeScale);

  let label: number | null = null;
  let labelFrom = "";
  if (o.digital) [label, labelFrom] = [0, "digital, no label"];
  else if (o.shipWith) [label, labelFrom] = [0, `ships with #${o.shipWith}`];
  else if (o.labelCost != null && o.labelCostSource !== "estimate" && o.labelCostSource !== "quote") [label, labelFrom] = [o.labelCost, "label cost on the order"];
  else if (exportQuote) [label, labelFrom] = [exportQuote.price, "Simple Export quote"];
  else {
    const est = estimateLabel({ shippingPaid: o.shippingPaid, shipCountry: o.shipCountry, box: boxForOrder(o) }, ctx.past);
    if (est) [label, labelFrom] = [est.cost, `estimated: ${est.note}`];
    else gaps.push("no label estimate yet");
  }

  let production: number | null = null;
  if (o.digital) production = 0;
  else if (o.parts.length && o.parts.every((p) => p.part)) production = round(o.parts.reduce((s, p) => s + p.part!.cost * p.quantity, 0));
  else gaps.push("no parts linked, so no production cost");

  const net = label != null && production != null ? round(total - tax - fees - label - production) : null;
  return { total: round(total), tax: round(tax), fees, label: label == null ? null : round(label), labelFrom, production, net, gaps };
}
