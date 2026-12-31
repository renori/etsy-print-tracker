import { db } from "../lib/db.js";
import { etsyGet, etsyPutJson, EtsyError } from "./client.js";
import { comboMatches, type Combo } from "./listings.js";
import { loadMappings, matchMapping, parseLines, type OrderLine } from "../lib/orderLines.js";
import { printedStockReport } from "../scheduler/queue.js";

/**
 * Etsy Stock: how many of each listing option to show on Etsy.
 *
 * Etsy's quantity is treated as a sales cap, not shelf stock. Each part has a rule:
 *  - buffer: keep `bufferDays` of sales listed at a surge pace (the faster of the
 *    7- and 30-day pace × surgeFactor), never fewer than minQty. Topped up once an
 *    option falls below topUpAt of that.
 *  - capped: never list more than the part's weekly print hours allow. Room =
 *    (hours ÷ print time) + on hand + printing − already needed by open orders,
 *    shared by every option on every listing that uses the part (split by pace,
 *    since Etsy can't share one counter across listings).
 * An option takes the tightest of its capped parts; with none, its buffer target.
 */

export const MAX_QTY = 999;
const DAY = 864e5;

export async function stockSettings() {
  return db.etsyStockSettings.upsert({ where: { id: 1 }, create: { id: 1 }, update: {} });
}

export const comboLabel = (c: Combo) => c.map((v) => v.value).join(" / ") || "No options";
const key = (c: Combo) => JSON.stringify(c);

type Usage = { optionKey: string; perSale: number; pace: number; /** Most sales this option can use (another part limits it). */ max?: number };

/** Splits `room` units of a part between the options using it: one sale each first (busiest first), the rest by pace. Returns sales per option. */
export function allocate(room: number, users: Usage[]): Map<string, number> {
  const units = new Map(users.map((u) => [u.optionKey, 0]));
  let left = Math.max(0, Math.floor(room));
  const byPace = [...users].sort((a, b) => b.pace - a.pace);
  const cap = (u: Usage) => (u.max == null ? Infinity : u.max * u.perSale);
  for (const u of byPace) {
    if (left < u.perSale || cap(u) < u.perSale) continue;
    units.set(u.optionKey, u.perSale);
    left -= u.perSale;
  }
  // New products with no sales yet still get a share.
  const weight = (u: Usage) => Math.max(u.pace, 0.05);
  const open = () => byPace.filter((u) => units.get(u.optionKey)! + u.perSale <= cap(u));
  for (let round = 0; round < 3 && left > 0; round++) {
    const users2 = open();
    const total = users2.reduce((s, u) => s + weight(u), 0);
    if (!total) break;
    const start = left;
    for (const u of users2) {
      const room2 = cap(u) - units.get(u.optionKey)!;
      const extra = Math.min(room2, Math.floor((start * weight(u)) / total / u.perSale) * u.perSale);
      units.set(u.optionKey, units.get(u.optionKey)! + extra);
      left -= extra;
    }
  }
  {
    // Whatever rounding left over goes to the busiest options, a sale at a time.
    for (let moved = true; moved && left > 0; ) {
      moved = false;
      for (const u of byPace)
        if (left >= u.perSale && units.get(u.optionKey)! + u.perSale <= cap(u)) {
          units.set(u.optionKey, units.get(u.optionKey)! + u.perSale);
          left -= u.perSale;
          moved = true;
        }
    }
  }
  return new Map(users.map((u) => [u.optionKey, Math.floor(units.get(u.optionKey)! / u.perSale)]));
}

export async function stockReport(now = new Date()) {
  const [settings, listings, mappings, stock, orders, creds, history] = await Promise.all([
    stockSettings(),
    db.etsyListing.findMany({ where: { state: { in: ["active", "sold_out"] }, hidden: false } }),
    loadMappings(),
    printedStockReport(),
    db.order.findMany({ where: { orderedAt: { gte: new Date(now.getTime() - 30 * DAY) }, etsyLines: { not: null } }, select: { orderedAt: true, etsyLines: true } }),
    db.etsyCredentials.findUnique({ where: { id: 1 } }),
    db.etsyStockChange.findMany({ orderBy: { at: "desc" }, take: 40 }),
  ]);
  const sales = orders.flatMap((o) => parseLines(o.etsyLines).map((l) => ({ ...l, at: o.orderedAt })));
  const partById = new Map(stock.map((s) => [s.part.id, s]));

  // ---- every option, with its pace and what's on Etsy now ----
  const options = listings
    .filter((l) => l.listingType !== "download")
    .flatMap((l) => {
      const combos: Combo[] = JSON.parse(l.combos);
      const qtys: (number | null)[] = JSON.parse(l.quantities);
      return combos.map((combo, i) => {
        const line: OrderLine = { listingId: l.listingId, title: l.title, quantity: 1, variations: combo };
        const m = matchMapping(line, mappings);
        const sold = (since: number) =>
          sales.filter((x) => x.listingId === l.listingId && x.at.getTime() >= since && comboMatches(combo, x)).reduce((s, x) => s + x.quantity, 0);
        const sold30 = sold(now.getTime() - 30 * DAY);
        const sold7 = sold(now.getTime() - 7 * DAY);
        const sold24h = sold(now.getTime() - DAY);
        const pace = Math.max(sold7 / 7, sold30 / 30);
        // Etsy counts down as orders come in; between reads, take off what sold since.
        const read = qtys[i] ?? null;
        const current = read == null ? null : Math.max(0, read - sold(l.syncedAt.getTime()));
        return {
          listingId: l.listingId,
          title: l.title,
          url: l.url,
          watchOnly: l.stockWatchOnly,
          quantityPerOption: l.quantityPerOption || combos.length === 1,
          combo,
          optionKey: `${l.listingId}|${key(combo)}`,
          label: comboLabel(combo),
          parts: m?.parts.map((p) => ({ partId: p.partId, quantity: p.quantity })) ?? null,
          pace: Math.round(pace * 100) / 100,
          sold7,
          sold30,
          surge: sold24h >= 3 && sold24h >= 3 * pace,
          etsyQty: read,
          current,
          daysLeft: current != null && pace > 0 ? Math.round((current / pace) * 10) / 10 : null,
        };
      });
    });

  // ---- capped parts: weekly room, shared out between the options that use it ----
  // Parts switched off in the Parts Catalog: listings still using them aren't stocked.
  const inactive = new Map((await db.part.findMany({ where: { active: false }, select: { id: true, name: true } })).map((p) => [p.id, p.name]));
  const cappedParts = stock.filter((s) => s.part.stockRule === "capped" && s.part.active);
  const pools = cappedParts.map((s) => {
    const hours = s.part.weeklyPrintHours ?? null;
    const perWeek = hours != null && s.part.printMinutes > 0 ? Math.floor((hours * 60) / s.part.printMinutes) : null;
    const room = perWeek == null ? null : Math.max(0, perWeek + s.onHand + s.printingNow - s.needed);
    const users = options.filter((o) => o.parts?.some((p) => p.partId === s.part.id));
    const shares = new Map<string, number>();
    return {
      partId: s.part.id,
      name: s.part.name,
      printMinutes: s.part.printMinutes,
      weeklyPrintHours: hours,
      perWeek,
      onHand: s.onHand,
      printingNow: s.printingNow,
      committed: s.needed,
      room,
      options: users.length,
      shares,
    };
  });
  const poolById = new Map(pools.map((p) => [p.partId, p]));
  // Share each pool out; then again, so units an option can't use (another part
  // holds it lower, e.g. a combo's grip) go to the other options instead.
  for (let pass = 0; pass < 3; pass++) {
    for (const pool of pools) {
      if (pool.room == null) continue;
      const users = options.filter((o) => o.parts?.some((p) => p.partId === pool.partId));
      const next = allocate(
        pool.room,
        users.map((o) => {
          const others = o.parts!.filter((p) => p.partId !== pool.partId && poolById.get(p.partId)?.room != null && pass > 0);
          const max = others.length ? Math.min(...others.map((p) => poolById.get(p.partId)!.shares.get(o.optionKey) ?? 0)) : undefined;
          return { optionKey: o.optionKey, perSale: o.parts!.find((p) => p.partId === pool.partId)!.quantity, pace: o.pace, max };
        }),
      );
      pool.shares.clear();
      for (const [k, v] of next) pool.shares.set(k, v);
    }
  }

  const bufferTarget = (pace: number) => Math.min(MAX_QTY, Math.max(settings.minQty, Math.ceil(pace * settings.bufferDays * settings.surgeFactor)));

  const rows = options.map((o) => {
    let target: number | null = null;
    let rule: "buffer" | "capped" | "unmapped" | "digital" | "retired" = "buffer";
    let why = "";
    let limitedBy: string | null = null;
    if (!o.parts) {
      rule = "unmapped";
      why = "Not in the Listing Map, so its parts are unknown.";
    } else if (!o.parts.length) {
      rule = "digital";
      why = "Nothing to print.";
    } else if (o.parts.some((p) => inactive.has(p.partId))) {
      rule = "retired";
      const names = o.parts.filter((p) => inactive.has(p.partId)).map((p) => inactive.get(p.partId));
      why = `Uses ${names.join(" and ")}, which is inactive in the Parts Catalog, so nothing is suggested.${
        o.current ? " Buyers can still order it on Etsy: deactivate the listing there, set this to 0, or re-map it in the Listing Map if it's now made from another part." : ""
      }`;
    } else {
      const capped = o.parts.filter((p) => poolById.has(p.partId));
      if (capped.length) {
        rule = "capped";
        const unset = capped.find((p) => poolById.get(p.partId)!.room == null);
        if (unset) why = `Set weekly print hours for ${partById.get(unset.partId)?.part.name ?? "its capped part"} to work out a limit.`;
        else {
          for (const p of capped) {
            const pool = poolById.get(p.partId)!;
            const n = pool.shares.get(o.optionKey) ?? 0;
            // On a tie, name the scarcer pool: that's what's really holding it.
            if (target == null || n < target || (n === target && (pool.room ?? 0) < (pools.find((x) => x.name === limitedBy)?.room ?? Infinity))) {
              target = n;
              limitedBy = pool.name;
            }
          }
          target = Math.min(MAX_QTY, target!);
          const pool = pools.find((p) => p.name === limitedBy)!;
          why = `${limitedBy}: room for ${pool.room} this week${pool.options > 1 ? `, shared by ${pool.options} options` : ""}.`;
        }
      } else {
        target = bufferTarget(o.pace);
        why =
          o.pace > 0
            ? `${settings.bufferDays} days at ${Math.round(o.pace * settings.surgeFactor * 100) / 100}/day (${o.pace}/day pace × ${settings.surgeFactor} for surges)`
            : `Minimum ${settings.minQty}; no sales in 30 days.`;
      }
    }
    // Suggest a change: capped options always follow their limit; buffer ones are topped up once they run low.
    let suggest: number | null = null;
    if (!o.watchOnly && target != null && o.current != null) {
      if (rule === "capped" && o.current !== target) suggest = target;
      if (rule === "buffer" && (o.current === 0 || o.current < Math.ceil(target * settings.topUpAt)) && target > o.current) suggest = target;
    }
    return { ...o, rule, target, why, limitedBy, suggest, parts: o.parts };
  });

  // A listing with one shared Etsy quantity: one target for all its options (the
  // tightest cap, else a buffer at the listing's combined pace).
  for (const id of new Set(rows.filter((r) => !r.quantityPerOption).map((r) => r.listingId))) {
    const group = rows.filter((r) => r.listingId === id && r.target != null);
    if (!group.length) continue;
    const capped = group.filter((r) => r.rule === "capped");
    const t = capped.length ? Math.min(...capped.map((r) => r.target!)) : bufferTarget(group.reduce((s, r) => s + r.pace, 0));
    const cur = group[0].current;
    for (const r of group) {
      r.target = t;
      r.why = `Etsy shares one quantity across this listing's options. ${r.why}`;
      r.suggest = null;
      if (!r.watchOnly && cur != null) {
        if (capped.length && cur !== t) r.suggest = t;
        if (!capped.length && (cur === 0 || cur < Math.ceil(t * settings.topUpAt)) && t > cur) r.suggest = t;
      }
    }
  }

  const soon = rows.filter((r) => r.current != null && r.rule !== "digital" && r.rule !== "retired" && (r.current === 0 || (r.daysLeft != null && r.daysLeft < 3)));
  return {
    settings,
    canEdit: !!creds?.accessToken && !!creds.scopes?.split(" ").includes("listings_w"),
    connected: !!creds?.accessToken,
    readAt: listings.reduce<Date | null>((d, l) => (!d || l.syncedAt < d ? l.syncedAt : d), null)?.toISOString() ?? null,
    pools: pools.map(({ shares, ...p }) => p),
    bufferParts: stock
      .filter((s) => s.part.stockRule !== "capped" && s.part.active && rows.some((r) => r.parts?.some((p) => p.partId === s.part.id)))
      .map((s) => ({ partId: s.part.id, name: s.part.name })),
    options: rows,
    alerts: {
      sellingOut: soon.length,
      surges: rows.filter((r) => r.surge).length,
      suggestions: rows.filter((r) => r.suggest != null).length,
    },
    history,
  };
}

// ---- writing to Etsy ----

interface Money {
  amount: number;
  divisor: number;
}
interface InvOffering {
  offering_id?: number;
  quantity: number;
  is_enabled: boolean;
  is_deleted?: boolean;
  price: Money | number;
  readiness_state_id?: number | null;
}
interface InvProduct {
  sku?: string | null;
  is_deleted?: boolean;
  property_values: { property_id: number; property_name?: string | null; scale_id?: number | null; value_ids?: number[]; values?: string[] }[];
  offerings: InvOffering[];
}
interface Inv {
  products: InvProduct[];
  price_on_property?: number[];
  quantity_on_property?: number[];
  sku_on_property?: number[];
  readiness_state_on_property?: number[];
}

const decodeHtml = (s: string) => s.replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
const comboOf = (p: InvProduct): Combo =>
  (p.property_values ?? []).filter((v) => v.property_name && v.values?.length).map((v) => ({ name: decodeHtml(v.property_name!), value: decodeHtml(v.values!.join(", ")) }));
const price = (m: Money | number) => (typeof m === "number" ? m : Math.round((m.amount / m.divisor) * 100) / 100);

/**
 * Etsy's inventory update replaces the listing's whole inventory, so this sends
 * back exactly what Etsy has (prices, SKUs, options, processing profiles), with
 * only the quantities changed, then checks what Etsy saved.
 */
export function withQuantities(inv: Inv, changes: Map<string, number>) {
  const shared = !(inv.quantity_on_property?.length);
  const sharedQty = shared && changes.size ? Math.min(...changes.values()) : null;
  const body: Record<string, unknown> = {
    products: inv.products
      .filter((p) => !p.is_deleted)
      .map((p) => {
        const q = sharedQty ?? changes.get(key(comboOf(p)));
        return {
          sku: p.sku ?? "",
          property_values: p.property_values.map((v) => ({
            property_id: v.property_id,
            value_ids: v.value_ids ?? [],
            property_name: v.property_name ?? undefined,
            scale_id: v.scale_id ?? null,
            values: v.values ?? [],
          })),
          offerings: p.offerings
            .filter((o) => !o.is_deleted)
            .map((o) => ({
              price: price(o.price),
              quantity: q ?? o.quantity,
              is_enabled: o.is_enabled,
              ...(o.readiness_state_id != null ? { readiness_state_id: o.readiness_state_id } : {}),
            })),
        };
      }),
  };
  for (const k of ["price_on_property", "quantity_on_property", "sku_on_property", "readiness_state_on_property"] as const) if (inv[k]) body[k] = inv[k];
  return body;
}

export async function applyQuantities(listingId: string, changes: { combo: Combo; quantity: number }[]) {
  const listing = await db.etsyListing.findUniqueOrThrow({ where: { listingId } });
  const want = new Map(changes.map((c) => [key(c.combo), Math.max(0, Math.min(MAX_QTY, Math.round(c.quantity)))]));
  const log = async (ok: boolean, error: string | null, before: Map<string, number>) => {
    for (const c of changes)
      await db.etsyStockChange.create({
        data: { listingId, title: listing.title, option: comboLabel(c.combo), fromQty: before.get(key(c.combo)) ?? null, toQty: want.get(key(c.combo))!, ok, error },
      });
  };
  const inv = await etsyGet<Inv>(`/listings/${listingId}/inventory`);
  const before = new Map(inv.products.filter((p) => !p.is_deleted).map((p) => [key(comboOf(p)), p.offerings.find((o) => !o.is_deleted)?.quantity ?? 0]));
  try {
    const saved = await etsyPutJson<Inv>(`/listings/${listingId}/inventory`, withQuantities(inv, want));
    const after = new Map(saved.products.filter((p) => !p.is_deleted).map((p) => [key(comboOf(p)), p.offerings.find((o) => !o.is_deleted)?.quantity ?? 0]));
    const wrong = [...want].filter(([k, q]) => !(inv.quantity_on_property?.length ? after.get(k) === q : [...after.values()].every((x) => x === Math.min(...want.values()))));
    if (wrong.length) throw new EtsyError(`Etsy saved different quantities than asked for (${wrong.map(([k]) => comboLabel(JSON.parse(k))).join(", ")}).`);
    // Keep the tracker's copy current, so "sold since read" starts from here.
    const combos: Combo[] = JSON.parse(listing.combos);
    await db.etsyListing.update({
      where: { listingId },
      data: { quantities: JSON.stringify(combos.map((c) => after.get(key(c)) ?? null)), quantityPerOption: !!saved.quantity_on_property?.length, syncedAt: new Date() },
    });
    await log(true, null, before);
    return { ok: true, quantities: Object.fromEntries([...after].map(([k, q]) => [comboLabel(JSON.parse(k)), q])) };
  } catch (err) {
    await log(false, err instanceof Error ? err.message : String(err), before);
    throw err;
  }
}
