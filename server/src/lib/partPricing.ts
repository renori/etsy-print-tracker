import { db } from "./db.js";
import { depreciationReport } from "./depreciation.js";

/** The value most parts use (rounded to `digits`); ties and all-different sets fall back to the median. */
export function typical(values: number[], digits = 3): number | null {
  const xs = values.filter((v) => Number.isFinite(v) && v > 0).map((v) => Number(v.toFixed(digits)));
  if (!xs.length) return null;
  const counts = new Map<number, number>();
  for (const x of xs) counts.set(x, (counts.get(x) ?? 0) + 1);
  const top = Math.max(...counts.values());
  const modes = [...counts].filter(([, n]) => n === top).map(([v]) => v);
  if (modes.length === 1 && top > 1) return modes[0];
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : Number(((s[mid - 1] + s[mid]) / 2).toFixed(digits));
}

/**
 * Rates the Parts Catalog form fills costs from, learned from the catalog
 * itself (what most parts use), so a new part is priced like the rest:
 * filament $/kg, electricity per print hour, labor per touch minute,
 * depreciation per print hour (the printer rate when that's set up), the
 * box/bag/wrap costs for each package type, and the usual margin.
 */
export async function partPricing() {
  const [parts, boxes, dep] = await Promise.all([
    db.part.findMany({ where: { printMinutes: { gt: 0 } } }),
    db.box.findMany({ select: { name: true, costEach: true } }),
    depreciationReport(),
  ]);
  const perHour = (f: (p: (typeof parts)[number]) => number) => typical(parts.map((p) => f(p) / (p.printMinutes / 60)), 4);
  const packages: Record<string, { shippingBoxCost: number; bagCost: number; wrappingCost: number; parts: number }> = {};
  for (const name of new Set([...parts.map((p) => p.packageType).filter((x): x is string => !!x), ...boxes.map((b) => b.name)])) {
    const same = parts.filter((p) => p.packageType === name);
    const box = boxes.find((b) => b.name === name)?.costEach;
    packages[name] = {
      shippingBoxCost: typical(same.map((p) => p.shippingBoxCost)) ?? box ?? 0,
      bagCost: typical(same.map((p) => p.bagCost)) ?? 0,
      wrappingCost: typical(same.map((p) => p.wrappingCost)) ?? 0,
      parts: same.length,
    };
  }
  const priced = parts.filter((p) => p.listPrice && p.listPrice > 0 && p.cost > 0);
  return {
    filamentPricePerKg: typical(parts.map((p) => p.filamentPricePerKg), 2),
    electricityPerHour: perHour((p) => p.electricityCost),
    laborPerMinute: typical(parts.filter((p) => p.touchTimeMinutes > 0).map((p) => p.laborCost / p.touchTimeMinutes), 4),
    depreciationPerHour: dep.auto && dep.shopRate != null ? dep.shopRate : perHour((p) => p.depreciation),
    depreciationFromPrinters: dep.auto && dep.shopRate != null,
    margin: typical(priced.map((p) => (p.listPrice! - p.cost) / p.listPrice!), 2),
    packages,
    basedOn: parts.length,
  };
}
