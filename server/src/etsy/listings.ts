import { db } from "../lib/db.js";
import { etsyBudgetOk, etsyGet } from "./client.js";
import { matchMapping, loadMappings, parseLines, type OrderLine } from "../lib/orderLines.js";
import { similarity, MATCH_THRESHOLD } from "../lib/electricity.js";

interface PropertyValue {
  property_id?: number;
  property_name?: string | null;
  values?: string[];
}
interface InventoryProduct {
  product_id?: number;
  is_deleted?: boolean;
  offerings?: { is_enabled?: boolean; is_deleted?: boolean; quantity?: number }[];
  property_values?: PropertyValue[];
}
interface Inventory {
  products?: InventoryProduct[];
  quantity_on_property?: number[];
}
interface EtsyListingApi {
  listing_id: number;
  title: string;
  state: string;
  url?: string;
  listing_type?: string;
  has_variations?: boolean;
  inventory?: Inventory | null;
}

export type Combo = { name: string; value: string }[];
export type Option = { name: string; values: string[] };

// Etsy sends titles with HTML entities (&quot; &#39; &amp;).
const decode = (s: string) =>
  s
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");

/** Every option combination a buyer can pick, from the listing's inventory. */
export function combosOf(inv: Inventory | null | undefined): Combo[] {
  const seen = new Map<string, Combo>();
  for (const p of inv?.products ?? []) {
    if (p.is_deleted) continue;
    const offers = (p.offerings ?? []).filter((o) => !o.is_deleted);
    if (offers.length && offers.every((o) => o.is_enabled === false)) continue; // switched off: buyers can't choose it
    const combo = (p.property_values ?? [])
      .filter((v) => v.property_name && v.values?.length)
      .map((v) => ({ name: decode(v.property_name!), value: decode(v.values!.join(", ")) }));
    seen.set(JSON.stringify(combo), combo);
  }
  return seen.size ? [...seen.values()] : [[]];
}

/** Etsy's quantity for each combo (aligned with combosOf), from the first live offering. */
export function quantitiesOf(inv: Inventory | null | undefined, combos: Combo[]): (number | null)[] {
  const byKey = new Map<string, number>();
  for (const p of inv?.products ?? []) {
    if (p.is_deleted) continue;
    const combo = (p.property_values ?? [])
      .filter((v) => v.property_name && v.values?.length)
      .map((v) => ({ name: decode(v.property_name!), value: decode(v.values!.join(", ")) }));
    const offer = (p.offerings ?? []).find((o) => !o.is_deleted && o.is_enabled !== false);
    if (offer?.quantity != null) byKey.set(JSON.stringify(combo), offer.quantity);
  }
  return combos.map((c) => byKey.get(JSON.stringify(c)) ?? null);
}

export function optionsOf(combos: Combo[]): Option[] {
  const out: Option[] = [];
  for (const c of combos)
    for (const { name, value } of c) {
      const o = out.find((x) => x.name === name) ?? (out.push({ name, values: [] }), out[out.length - 1]);
      if (!o.values.includes(value)) o.values.push(value);
    }
  return out;
}

const STATES = ["active", "inactive", "sold_out", "expired", "draft"];
// Hourly, so Etsy Stock sees quantities fall in good time (one or two requests).
const EVERY_MS = 60 * 60 * 1000;
let lastRun = 0;

/**
 * Pulls every listing in the shop with its variation options (Etsy's inventory)
 * into EtsyListing. Scheduled syncs do this at most hourly; the Listing
 * Map's refresh forces it. Mapping titles follow renamed listings.
 */
export async function syncListings(force = false) {
  const shopId = process.env.ETSY_SHOP_ID;
  if (!shopId) throw new Error("ETSY_SHOP_ID is not set");
  if (!force && Date.now() - lastRun < EVERY_MS) return { skipped: true as const };
  if (!force && !etsyBudgetOk()) return { skipped: true as const };
  if (!force && !lastRun) {
    // After a restart, use when the table was last filled.
    const newest = await db.etsyListing.findFirst({ orderBy: { syncedAt: "desc" }, select: { syncedAt: true } });
    if (newest && Date.now() - newest.syncedAt.getTime() < EVERY_MS) {
      lastRun = newest.syncedAt.getTime();
      return { skipped: true as const };
    }
  }

  const found: EtsyListingApi[] = [];
  const failed: string[] = [];
  for (const state of STATES) {
    for (let offset = 0; offset < 2000; offset += 100) {
      let page: { count: number; results: EtsyListingApi[] };
      try {
        page = await etsyGet(`/shops/${shopId}/listings`, { state, limit: 100, offset, includes: "Inventory" });
      } catch (err) {
        // Active listings are the ones that matter; another state failing shouldn't lose them.
        if (state === "active") throw err;
        failed.push(state);
        break;
      }
      found.push(...page.results);
      if (page.results.length < 100) break;
    }
  }

  const now = new Date();
  let titlesUpdated = 0;
  for (const l of found) {
    let inv = l.inventory;
    // Some responses leave inventory out; ask for it on its own when there are options to find.
    if (inv == null && l.has_variations !== false) {
      try {
        inv = await etsyGet<Inventory>(`/listings/${l.listing_id}/inventory`);
      } catch {
        inv = null;
      }
    }
    const combos = combosOf(inv);
    const id = String(l.listing_id);
    const title = decode(l.title);
    const data = {
      title,
      state: l.state,
      url: l.url ?? null,
      listingType: l.listing_type ?? null,
      options: JSON.stringify(optionsOf(combos)),
      combos: JSON.stringify(combos),
      quantities: JSON.stringify(quantitiesOf(inv, combos)),
      quantityPerOption: (inv?.quantity_on_property?.length ?? 0) > 0,
      syncedAt: now,
    };
    await db.etsyListing.upsert({ where: { listingId: id }, create: { listingId: id, ...data }, update: data });
    const r = await db.listingMapping.updateMany({ where: { etsyListingId: id, listingTitle: { not: title } }, data: { listingTitle: title } });
    titlesUpdated += r.count;
  }
  const ids = found.map((l) => String(l.listing_id));
  const removed = await db.etsyListing.updateMany({ where: { listingId: { notIn: ids }, state: { notIn: ["removed", ...failed] } }, data: { state: "removed", syncedAt: now } });
  lastRun = Date.now();
  return { skipped: false as const, listings: found.length, removed: removed.count, titlesUpdated };
}

const SALES_DAYS = 90;
export const comboMatches = (combo: Combo, line: OrderLine) =>
  combo.every((c) => line.variations.some((v) => v.name.toLowerCase() === c.name.toLowerCase() && v.value.toLowerCase() === c.value.toLowerCase()));

/**
 * Every listing option and what the Listing Map does with it: which row
 * matches (or none), plus recent sales so the busiest gaps come first, a
 * best-guess part for unmapped ones, and mapping rows that no longer match
 * anything on Etsy (a listing deleted, or an option renamed).
 */
export async function listingCoverage() {
  const [listings, mappings, parts, orders] = await Promise.all([
    db.etsyListing.findMany(),
    loadMappingsWithIds(),
    db.part.findMany({ where: { active: true }, select: { id: true, name: true } }),
    db.order.findMany({ where: { orderedAt: { gte: new Date(Date.now() - SALES_DAYS * 864e5) }, etsyLines: { not: null } }, select: { etsyLines: true } }),
  ]);
  const lines = orders.flatMap((o) => parseLines(o.etsyLines));
  const mappedIds = new Set(mappings.map((m) => m.etsyListingId));
  const hiddenIds = new Set(listings.filter((l) => l.hidden).map((l) => l.listingId));

  const rows = listings
    .filter((l) => !l.hidden && (l.state !== "removed" || mappedIds.has(l.listingId)))
    .map((l) => {
      const combos: Combo[] = JSON.parse(l.combos);
      const sold = lines.filter((x) => x.listingId === l.listingId);
      const options = combos.map((combo) => {
        const line: OrderLine = { listingId: l.listingId, title: l.title, quantity: 1, variations: combo };
        const m = matchMapping(line, mappings) as MappingWithId | null;
        const sales = sold.filter((x) => comboMatches(combo, x)).reduce((s, x) => s + x.quantity, 0);
        let guess: { partId: string; name: string } | null = null;
        if (!m) {
          const text = `${l.title} ${combo.map((c) => c.value).join(" ")}`;
          const best = parts.map((p) => ({ p, s: similarity(text, p.name) })).sort((a, b) => b.s - a.s)[0];
          if (best && best.s >= MATCH_THRESHOLD) guess = { partId: best.p.id, name: best.p.name };
        }
        return {
          combo,
          mappingId: m?.id ?? null,
          status: !m ? ("unmapped" as const) : m.parts.length === 0 ? ("digital" as const) : ("mapped" as const),
          parts: m?.parts.map((p) => ({ partId: p.partId, quantity: p.quantity })) ?? [],
          sales,
          guess,
        };
      });
      return {
        listingId: l.listingId,
        title: l.title,
        state: l.state,
        url: l.url,
        digitalListing: l.listingType === "download",
        options: JSON.parse(l.options) as Option[],
        combos: options,
        sales: sold.reduce((s, x) => s + x.quantity, 0),
      };
    })
    .sort((a, b) => b.sales - a.sales || a.title.localeCompare(b.title));

  const byId = new Map(rows.map((r) => [r.listingId, r]));
  const stale = listings.length
    ? mappings.filter((m) => !hiddenIds.has(m.etsyListingId)).flatMap((m): { mappingId: string; reason: "notOnEtsy" | "matchesNoOption" | "noOptions" }[] => {
        const l = byId.get(m.etsyListingId);
        if (!l || l.state === "removed") return [{ mappingId: m.id, reason: "notOnEtsy" }];
        if (m.variationContains && !l.combos.some((c) => c.mappingId === m.id))
          return [{ mappingId: m.id, reason: l.combos.some((c) => c.combo.length) ? "matchesNoOption" : "noOptions" }];
        return [];
      })
    : [];

  const all = rows.filter((r) => r.state !== "removed").flatMap((r) => r.combos);
  const newest = listings.reduce<Date | null>((d, l) => (!d || l.syncedAt > d ? l.syncedAt : d), null);
  return {
    syncedAt: newest?.toISOString() ?? null,
    salesDays: SALES_DAYS,
    totals: { listings: rows.filter((r) => r.state !== "removed").length, options: all.length, unmapped: all.filter((c) => c.status === "unmapped").length },
    listings: rows,
    stale,
    hidden: listings.filter((l) => l.hidden).map((l) => ({ listingId: l.listingId, title: l.title, state: l.state })),
  };
}

type MappingWithId = Awaited<ReturnType<typeof loadMappings>>[number] & { id: string };
async function loadMappingsWithIds(): Promise<MappingWithId[]> {
  return (await loadMappings()) as MappingWithId[];
}
