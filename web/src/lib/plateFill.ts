import type { PlateRecipe } from "../api/types";

export interface Row {
  partId: string;
  quantity: number;
}
export interface FillPart {
  id: string;
  printMinutes: number;
}

/** Recipes usable on this printer: its own plus printer-less ones ("" = any printer, so all). */
export function recipesFor(recipes: PlateRecipe[], printerId: string, activePrinterIds: string[]) {
  return recipes.filter(
    (r) => r.parts.length > 0 && (printerId ? !r.printerId || r.printerId === printerId : !r.printerId || activePrinterIds.includes(r.printerId)),
  );
}

/**
 * Builds one plate from the suggestions, the way the queue packs plates: a plate
 * recipe holds any mix of its parts up to each part's max; a part with no recipe
 * prints one per plate. `focus` parts must be on the plate; the recipe that
 * prints the most suggested hours (focus first) wins, and other suggested parts
 * that share it fill the remaining room.
 */
export function fillPlate({
  recipes,
  printerId,
  activePrinterIds,
  suggest,
  parts,
  focus,
}: {
  recipes: PlateRecipe[];
  printerId: string;
  activePrinterIds: string[];
  suggest: Map<string, number>;
  parts: FillPart[];
  focus: string[];
}): { rows: Row[]; recipe: PlateRecipe | null } {
  const minutes = new Map(parts.map((p) => [p.id, p.printMinutes || 1]));
  const want = (id: string) => Math.max(suggest.get(id) ?? 0, focus.includes(id) ? 1 : 0);
  let best: { recipe: PlateRecipe; rows: Row[]; score: number } | null = null;
  for (const recipe of recipesFor(recipes, printerId, activePrinterIds)) {
    if (focus.length && !focus.some((f) => recipe.parts.some((p) => p.partId === f))) continue;
    const rows: Row[] = [];
    let score = 0;
    for (const rp of recipe.parts) {
      const q = Math.min(want(rp.partId), rp.maxCount);
      if (q <= 0) continue;
      rows.push({ partId: rp.partId, quantity: q });
      score += q * (minutes.get(rp.partId) ?? 1) * (focus.includes(rp.partId) ? 1000 : 1);
    }
    // Ties go to a recipe for this exact printer, then to the fuller plate.
    const fill = rows.reduce((s, r) => s + r.quantity, 0) / recipe.parts.reduce((s, p) => s + p.maxCount, 0);
    score += (recipe.printerId ? 0.5 : 0) + fill * 0.1;
    if (rows.length && (!best || score > best.score)) best = { recipe, rows, score };
  }
  if (best) {
    // Focus parts first, in the order given.
    best.rows.sort((a, b) => rank(focus, a.partId) - rank(focus, b.partId));
    return { rows: best.rows, recipe: best.recipe };
  }
  // No recipe takes them: one of each focus part, as the queue would plan it.
  return { rows: focus.map((partId) => ({ partId, quantity: 1 })), recipe: null };
}

const rank = (focus: string[], id: string) => (focus.includes(id) ? focus.indexOf(id) : focus.length);

/** The recipe the current plate matches on this printer: one that has every part, preferring one it fits. */
export function matchRecipe(recipes: PlateRecipe[], printerId: string, activePrinterIds: string[], rows: Row[]) {
  if (!rows.length) return null;
  const has = recipesFor(recipes, printerId, activePrinterIds).filter((r) => rows.every((x) => r.parts.some((p) => p.partId === x.partId)));
  const fits = (r: PlateRecipe) => rows.every((x) => x.quantity <= (r.parts.find((p) => p.partId === x.partId)?.maxCount ?? 0));
  // Over every recipe: show the roomiest one, so the warning names the most that fits.
  const roomFor = (r: PlateRecipe) => rows.reduce((s, x) => s + (r.parts.find((p) => p.partId === x.partId)?.maxCount ?? 0), 0);
  return has.find(fits) ?? has.sort((a, b) => roomFor(b) - roomFor(a))[0] ?? null;
}

/** Plate time the way the queue estimates it: recipe plate time × how full the plate is, else catalog time per part. */
export function plateMinutes(recipe: PlateRecipe | null, rows: Row[], parts: FillPart[]) {
  if (recipe?.plateMinutes != null) {
    const max = recipe.parts.reduce((s, p) => s + p.maxCount, 0);
    const n = rows.reduce((s, r) => s + r.quantity, 0);
    return Math.round(recipe.plateMinutes * Math.min(1, max ? n / max : 1));
  }
  const m = new Map(parts.map((p) => [p.id, p.printMinutes]));
  return Math.round(rows.reduce((s, r) => s + (m.get(r.partId) ?? 0) * r.quantity, 0));
}
