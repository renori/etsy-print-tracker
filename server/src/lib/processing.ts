import { db } from "./db.js";
import { etsyGet, etsyPut, isEtsyConnected } from "../etsy/client.js";
import { shipmentPlan } from "./shipments.js";

/**
 * Processing-time throttle: keeps drop-offs near the cap by lengthening the
 * "ships in X–Y days" on one Etsy processing profile when the next drop-offs
 * fill up, and shortening it again when there's room. Only that profile's
 * days change: listings, prices and quantities are never touched (every
 * listing on the profile follows it).
 *
 *   busy   when the next `lookahead` drop-offs are ≥ busyAt % full
 *   normal when they're ≤ normalAt % full (in between: leave as is)
 */

interface Profile {
  readiness_state_id: number;
  readiness_state?: "ready_to_ship" | "made_to_order";
  min_processing_days?: number;
  max_processing_days?: number;
  processing_days_display_label?: string;
}

const shopId = () => {
  const id = process.env.ETSY_SHOP_ID;
  if (!id) throw new Error("ETSY_SHOP_ID is not set");
  return id;
};
const label = (min?: number, max?: number) => (min == null ? "?" : min === max ? `${min} day${min === 1 ? "" : "s"}` : `${min}–${max} days`);

let profileCache: { at: number; profiles: (Profile & { listings: number })[] } | null = null;

/** The shop's processing profiles, with how many active listings use each (cached 10 minutes). */
export async function listProfiles(fresh = false) {
  if (!fresh && profileCache && Date.now() - profileCache.at < 10 * 60_000) return profileCache.profiles;
  const { results } = await etsyGet<{ results: Profile[] }>(`/shops/${shopId()}/readiness-state-definitions`, { limit: 100 });
  const counts = new Map<number, number>();
  for (let offset = 0; offset < 1000; offset += 100) {
    const page = await etsyGet<{ results: { readiness_state_id?: number | null }[] }>(`/shops/${shopId()}/listings`, { state: "active", limit: 100, offset });
    for (const l of page.results) if (l.readiness_state_id) counts.set(l.readiness_state_id, (counts.get(l.readiness_state_id) ?? 0) + 1);
    if (page.results.length < 100) break;
  }
  const profiles = results.map((p) => ({ ...p, listings: counts.get(p.readiness_state_id) ?? 0 })).sort((a, b) => b.listings - a.listings);
  profileCache = { at: Date.now(), profiles };
  return profiles;
}

export async function processingSettings() {
  return db.processingSettings.upsert({ where: { id: 1 }, create: { id: 1 }, update: {} });
}

/** How full the next drop-offs are, and which processing time that calls for. */
export async function evaluate(profile?: Profile | null) {
  const s = await processingSettings();
  const plan = await shipmentPlan();
  const next = plan.shipments.slice(0, s.lookahead);
  const capacity = next.reduce((n, sh) => n + sh.cap, 0);
  const committed = next.reduce((n, sh) => n + sh.items, 0);
  const fullness = capacity ? Math.round((committed / capacity) * 100) : 0;
  const isBusy = profile ? profile.min_processing_days === s.busyMin && profile.max_processing_days === s.busyMax : null;
  const isNormal = profile ? profile.min_processing_days === s.normalMin && profile.max_processing_days === s.normalMax : null;
  const want: "busy" | "normal" | null = fullness >= s.busyAt ? "busy" : fullness <= s.normalAt ? "normal" : null;
  const needed = want === "busy" ? !isBusy : want === "normal" ? !isNormal : false;
  return {
    fullness,
    committed,
    capacity,
    dropOffs: next.map((sh) => ({ label: sh.label, items: sh.items, cap: sh.cap })),
    want,
    current: profile ? label(profile.min_processing_days, profile.max_processing_days) : null,
    target: want === "busy" ? label(s.busyMin, s.busyMax) : want === "normal" ? label(s.normalMin, s.normalMax) : null,
    needed: !!profile && needed,
    reason:
      want === "busy"
        ? `next ${next.length} drop-off${next.length === 1 ? " is" : "s are"} ${fullness}% full (${committed} of ${capacity} items)`
        : want === "normal"
          ? `next ${next.length} drop-off${next.length === 1 ? " is" : "s are"} only ${fullness}% full (${committed} of ${capacity} items)`
          : `next drop-offs are ${fullness}% full: between ${s.normalAt}% and ${s.busyAt}%, so no change`,
  };
}

/** Set the chosen profile to the busy or normal days (records the attempt either way). */
export async function applyProcessing(state: "busy" | "normal", reason: string, automatic: boolean) {
  const s = await processingSettings();
  if (!s.profileId) throw new Error("Pick which processing profile to adjust first.");
  const profiles = await listProfiles(true);
  const profile = profiles.find((p) => String(p.readiness_state_id) === s.profileId);
  if (!profile) throw new Error("That processing profile no longer exists on Etsy. Pick another one.");
  const [min, max] = state === "busy" ? [s.busyMin, s.busyMax] : [s.normalMin, s.normalMax];
  const from = label(profile.min_processing_days, profile.max_processing_days);
  const to = label(min, max);
  try {
    await etsyPut(`/shops/${shopId()}/readiness-state-definitions/${s.profileId}`, {
      readiness_state: profile.readiness_state ?? "made_to_order",
      min_processing_time: min,
      max_processing_time: max,
      processing_time_unit: "days",
    });
    profileCache = null;
    await db.processingChange.create({ data: { profileId: s.profileId, fromLabel: from, toLabel: to, reason, automatic, ok: true } });
    return { from, to };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await db.processingChange.create({ data: { profileId: s.profileId, fromLabel: from, toLabel: to, reason, automatic, ok: false, error: msg } });
    throw err;
  }
}

/** Called after each Etsy sync: in automatic mode, switch when the drop-offs call for it. Never throws. */
export async function autoAdjustProcessing() {
  try {
    const s = await processingSettings();
    if (!s.enabled || !s.automatic || !s.profileId || !(await isEtsyConnected())) return null;
    const profile = (await listProfiles()).find((p) => String(p.readiness_state_id) === s.profileId);
    const ev = await evaluate(profile);
    if (!ev.needed || !ev.want) return null;
    // Don't retry a failed change every 15 minutes: wait an hour after a failure.
    const lastFail = await db.processingChange.findFirst({ where: { ok: false }, orderBy: { at: "desc" } });
    if (lastFail && Date.now() - lastFail.at.getTime() < 3_600_000) return null;
    return await applyProcessing(ev.want, ev.reason, true);
  } catch (err) {
    console.error("[processing] automatic adjustment failed:", err);
    return null;
  }
}
