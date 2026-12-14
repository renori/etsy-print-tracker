import { db } from "./db.js";

/**
 * Etsy's own money for a period, rebuilt from the payment-account ledger the
 * sync stores, grouped the way Etsy's "Your net profit on Etsy" statement
 * groups it (Sales, Fees, Marketing, Shipping). This is what the tax numbers
 * should come from: it includes the charges that aren't tied to one order
 * (listing renewals, Etsy Ads, Share & Save credits, replacement labels),
 * and actual label charges instead of estimates.
 */

type Group = "sales" | "fees" | "marketing" | "shipping";

interface LineDef {
  group: Group;
  key: string;
  label: string;
  /** Ledger types (exact or regex) that are the charge itself. */
  match: (t: string) => boolean;
}

const t = (...names: string[]) => (x: string) => names.includes(x);

/** Order matters: first match wins. */
const LINES: LineDef[] = [
  { group: "sales", key: "sales", label: "Total sales", match: t("PAYMENT_GROSS") },
  { group: "sales", key: "refunds", label: "Refunds", match: t("REFUND_GROSS") },
  { group: "sales", key: "taxes", label: "Duties, fees, and taxes (paid by buyer, remitted by Etsy)", match: (x) => /^(sales_tax|vat_|buyer_fee|duty|.*_tax(_ep)?$)/i.test(x) && !/subscription|shipping_label|refund/i.test(x) },
  { group: "fees", key: "listing", label: "Listing fees", match: (x) => /^(listing|renew)/.test(x) && !/_refund$/.test(x) },
  { group: "fees", key: "transaction", label: "Transaction fees", match: (x) => /^(transaction|shipping_transaction)/.test(x) && !/_refund$/.test(x) },
  { group: "fees", key: "processing", label: "Processing fees", match: t("PAYMENT_PROCESSING_FEE") },
  { group: "fees", key: "shareSave", label: "Share & Save refund", match: (x) => /^(SELLER_DRIVEN_TRAFFIC_CREDIT|sdt_)/i.test(x) },
  { group: "fees", key: "setup", label: "One-time shop set-up fee", match: (x) => /^seller_onboarding_fee/.test(x) },
  { group: "fees", key: "subscription", label: "Etsy Plus / subscription", match: (x) => /subscription/i.test(x) },
  { group: "marketing", key: "ads", label: "Etsy Ads", match: (x) => /^prolist/.test(x) },
  { group: "marketing", key: "offsite", label: "Offsite Ads", match: (x) => /^offsite_ads/.test(x) },
  { group: "shipping", key: "labels", label: "Shipping labels", match: (x) => /^shipping_label/.test(x) || /^postage/.test(x) },
];

/** Money moving to/from your bank, not income or expense. */
const IGNORE = /^(DISBURSE|disbursement|deposit|RESERVE|reserve|RECOUP|PAYOUT|payment_(account|method))/i;
/** Refunds/credits of a charge go to the same line's "credits". */
const isCredit = (type: string) => /_refund$|^REFUND_PROCESSING_FEE$|_credit$|_payment$/i.test(type) && !/^SELLER_DRIVEN_TRAFFIC_CREDIT$/.test(type);

const lineFor = (type: string): LineDef | null => {
  if (type === "REFUND_PROCESSING_FEE") return LINES.find((l) => l.key === "processing")!;
  const base = type.replace(/_refund$/, "").replace(/_payment$/, "");
  return LINES.find((l) => l.match(type) || l.match(base)) ?? null;
};

export interface StatementLine {
  group: Group;
  key: string;
  label: string;
  /** Charges (or sales) as signed amounts: sales positive, charges negative. */
  amount: number;
  /** Refunds/credits back to you on this line (positive). */
  credits: number;
  count: number;
  net: number;
}

export interface EtsyStatement {
  from: string;
  to: string;
  /** Ledger history starts here; earlier money isn't covered. */
  ledgerStarts: string | null;
  lines: StatementLine[];
  totals: Record<Group, number>;
  netProfit: number;
  /** Ledger types not in any group (shown so nothing goes missing silently). */
  other: { type: string; amount: number; count: number }[];
  /** Schedule C view. */
  scheduleC: {
    grossReceipts: number;
    returns: number;
    advertising: number;
    commissionsAndFees: number;
    postage: number;
  };
  labelCount: number;
  saleCount: number;
}

const r2 = (n: number) => Math.round(n * 100) / 100;

export async function etsyStatement(from: Date, to: Date): Promise<EtsyStatement> {
  const [rows, first] = await Promise.all([
    db.etsyLedgerEntry.findMany({ where: { createdAt: { gte: from, lt: to } } }),
    db.etsyLedgerEntry.findFirst({ orderBy: { createdAt: "asc" }, select: { createdAt: true } }),
  ]);
  const lines = new Map<string, StatementLine>(LINES.map((l) => [l.key, { group: l.group, key: l.key, label: l.label, amount: 0, credits: 0, count: 0, net: 0 }]));
  const other = new Map<string, { type: string; amount: number; count: number }>();
  for (const e of rows) {
    if (IGNORE.test(e.ledgerType)) continue;
    const def = lineFor(e.ledgerType);
    if (!def) {
      const o = other.get(e.ledgerType) ?? { type: e.ledgerType, amount: 0, count: 0 };
      o.amount += e.amount;
      o.count++;
      other.set(e.ledgerType, o);
      continue;
    }
    const l = lines.get(def.key)!;
    // Share & Save is itself a credit; its reversals are the charge.
    if (def.key === "shareSave" || !isCredit(e.ledgerType)) {
      l.amount += e.amount;
      if (e.amount !== 0 && (def.key !== "shareSave" || e.amount > 0)) l.count++;
    } else l.credits += e.amount;
  }
  for (const l of lines.values()) {
    l.amount = r2(l.amount);
    l.credits = r2(l.credits);
    l.net = r2(l.amount + l.credits);
  }
  const list = [...lines.values()].filter((l) => l.amount !== 0 || l.credits !== 0 || ["sales", "refunds", "taxes", "labels"].includes(l.key));
  const totals = { sales: 0, fees: 0, marketing: 0, shipping: 0 } as Record<Group, number>;
  for (const l of list) totals[l.group] = r2(totals[l.group] + l.net);
  const get = (k: string) => lines.get(k)!;

  return {
    from: from.toISOString(),
    to: to.toISOString(),
    ledgerStarts: first?.createdAt.toISOString() ?? null,
    lines: list,
    totals,
    netProfit: r2(totals.sales + totals.fees + totals.marketing + totals.shipping),
    other: [...other.values()].map((o) => ({ ...o, amount: r2(o.amount) })),
    scheduleC: {
      // Sales tax Etsy collected and paid over isn't your income; the refunded part of it isn't a return either.
      grossReceipts: r2(get("sales").amount + get("taxes").amount),
      returns: r2(-(get("refunds").net) - get("taxes").credits),
      advertising: r2(-totals.marketing),
      commissionsAndFees: r2(-totals.fees),
      postage: r2(-totals.shipping),
    },
    labelCount: rows.filter((e) => e.ledgerType === "shipping_labels").length,
    saleCount: get("sales").count,
  };
}
