import { db } from "./db.js";

/**
 * Printer depreciation for pricing and margins (not taxes: those deduct the
 * purchase under Schedule C line 13).
 *
 *   rate per print hour = (purchase − resale) ÷ (life in years × print hours a year) + wear parts per hour
 *
 * Print hours a year come from the printer's own plates in the print queue
 * log, unless typed in. Parts aren't tied to one printer, so each part's
 * Depreciation uses the shop rate: the printers' rates weighted by how much
 * each one prints.
 */

const DAY = 86_400_000;
/** Measure usage over this window, once there's at least MIN_DAYS of log. */
const WINDOW_DAYS = 90;
const MIN_DAYS = 14;
/** Used when there's no log yet and no hours typed in. */
const ASSUMED_HOURS_PER_DAY = 8;

export interface PrinterRate {
  id: string;
  name: string;
  active: boolean;
  /** $ per print hour, or null without a purchase price. */
  rate: number | null;
  hoursPerYear: number;
  hoursSource: "typed" | "measured" | "assumed";
  /** Print hours logged in the measuring window, and its length in days. */
  loggedHours: number;
  loggedDays: number;
  lossPerYear: number | null;
  wearPerHour: number;
  missing: string[];
}

export interface DepreciationReport {
  printers: PrinterRate[];
  /** Shop rate applied to parts (null until a printer has a purchase price). */
  shopRate: number | null;
  auto: boolean;
}

const r4 = (n: number) => Math.round(n * 10_000) / 10_000;

export async function depreciationReport(now = new Date()): Promise<DepreciationReport> {
  const [printers, settings, plates] = await Promise.all([
    db.printer.findMany({ orderBy: { name: "asc" } }),
    db.scheduleSettings.findUnique({ where: { id: 1 } }),
    db.plateQueueEntry.findMany({
      where: { started: true, printerId: { not: null }, startedAt: { gte: new Date(now.getTime() - WINDOW_DAYS * DAY), lte: now } },
      select: { printerId: true, startedAt: true, printMinutes: true },
    }),
  ]);
  const first = plates.reduce<Date | null>((m, p) => (!m || p.startedAt! < m ? p.startedAt! : m), null);
  const days = first ? Math.min(WINDOW_DAYS, (now.getTime() - first.getTime()) / DAY) : 0;
  const minutes = new Map<string, number>();
  for (const p of plates) minutes.set(p.printerId!, (minutes.get(p.printerId!) ?? 0) + p.printMinutes);

  const rows: PrinterRate[] = printers.map((p) => {
    const loggedHours = (minutes.get(p.id) ?? 0) / 60;
    let hoursPerYear: number;
    let hoursSource: PrinterRate["hoursSource"];
    if (p.hoursPerYear && p.hoursPerYear > 0) [hoursPerYear, hoursSource] = [p.hoursPerYear, "typed"];
    else if (days >= MIN_DAYS && loggedHours > 0) [hoursPerYear, hoursSource] = [(loggedHours / days) * 365, "measured"];
    else [hoursPerYear, hoursSource] = [ASSUMED_HOURS_PER_DAY * 365, "assumed"];
    const missing = [p.purchasePrice == null && "purchase price", p.lifeYears == null && "expected life"].filter((x): x is string => !!x);
    const wear = p.wearPerHour ?? 0;
    const lossPerYear = p.purchasePrice != null ? (p.purchasePrice - (p.resaleValue ?? 0)) / (p.lifeYears && p.lifeYears > 0 ? p.lifeYears : 3) : null;
    const rate = lossPerYear != null ? Math.max(0, lossPerYear / hoursPerYear) + wear : null;
    return {
      id: p.id,
      name: p.name,
      active: p.active,
      rate: rate != null ? r4(rate) : null,
      hoursPerYear: Math.round(hoursPerYear),
      hoursSource,
      loggedHours: Math.round(loggedHours * 10) / 10,
      loggedDays: Math.round(days),
      lossPerYear: lossPerYear != null ? Math.round(lossPerYear * 100) / 100 : null,
      wearPerHour: wear,
      missing: p.purchasePrice == null ? missing : missing.filter((m) => m !== "purchase price"),
    };
  });

  const priced = rows.filter((r) => r.active && r.rate != null);
  const weight = priced.reduce((n, r) => n + r.hoursPerYear, 0);
  const shopRate = priced.length && weight > 0 ? r4(priced.reduce((n, r) => n + r.rate! * r.hoursPerYear, 0) / weight) : null;
  return { printers: rows, shopRate, auto: settings?.depreciationAuto ?? true };
}

/**
 * Sets each part's Depreciation to print hours × the shop rate, moving its
 * Total cost by the same amount. Does nothing when switched off or no printer
 * has a purchase price yet. Returns how many parts changed.
 */
export async function applyDepreciation(partIds?: string[]): Promise<number> {
  const { shopRate, auto } = await depreciationReport();
  if (!auto || shopRate == null) return 0;
  const parts = await db.part.findMany({ where: partIds ? { id: { in: partIds } } : undefined, select: { id: true, printMinutes: true, depreciation: true, cost: true } });
  let n = 0;
  for (const p of parts) {
    const dep = Math.round((p.printMinutes / 60) * shopRate * 10_000) / 10_000;
    if (Math.abs(dep - p.depreciation) < 0.0005) continue;
    await db.part.update({ where: { id: p.id }, data: { depreciation: dep, cost: Math.round((p.cost - p.depreciation + dep) * 10_000) / 10_000 } });
    n++;
  }
  return n;
}

/** Fire-and-forget version for after edits; never throws. */
export function applyDepreciationSoon(partIds?: string[]) {
  applyDepreciation(partIds).catch((err) => console.error("[depreciation] couldn't update parts:", err));
}
