import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { db } from "../lib/db.js";
import { isEtsyConnected } from "../etsy/client.js";
import { applyProcessing, evaluate, listProfiles, processingSettings } from "../lib/processing.js";

async function report(fresh = false) {
  const settings = await processingSettings();
  const connected = await isEtsyConnected();
  let profiles: Awaited<ReturnType<typeof listProfiles>> = [];
  let profilesError: string | null = null;
  if (connected)
    try {
      profiles = await listProfiles(fresh);
    } catch (err) {
      profilesError = err instanceof Error ? err.message : String(err);
    }
  const profile = profiles.find((p) => String(p.readiness_state_id) === settings.profileId) ?? null;
  const evaluation = await evaluate(profile);
  const history = await db.processingChange.findMany({ orderBy: { at: "desc" }, take: 20 });
  return { connected, settings, profiles, profilesError, profile, evaluation, history };
}

export default async function processingRoutes(app: FastifyInstance) {
  app.get("/processing", async (req) => report((req.query as { fresh?: string }).fresh === "1"));

  app.put("/processing/settings", async (req, reply) => {
    const days = z.number().int().min(1).max(10);
    const data = z
      .object({
        enabled: z.boolean().optional(),
        automatic: z.boolean().optional(),
        profileId: z.string().nullable().optional(),
        normalMin: days.optional(),
        normalMax: days.optional(),
        busyMin: days.optional(),
        busyMax: days.optional(),
        busyAt: z.number().int().min(10).max(200).optional(),
        normalAt: z.number().int().min(0).max(190).optional(),
        lookahead: z.number().int().min(1).max(6).optional(),
      })
      .parse(req.body);
    const next = { ...(await processingSettings()), ...data };
    if (next.normalMin > next.normalMax || next.busyMin > next.busyMax) return reply.code(400).send({ error: "The first day can't be more than the second (e.g. 1–3)." });
    if (next.normalAt >= next.busyAt) return reply.code(400).send({ error: "Go back to normal at a lower fullness than you go busy (e.g. busy at 90%, normal at 60%)." });
    if (next.normalMin === next.busyMin && next.normalMax === next.busyMax) return reply.code(400).send({ error: "Busy and normal days are the same." });
    await db.processingSettings.update({ where: { id: 1 }, data });
    return report();
  });

  /** Apply busy or normal days now (the Apply button in suggest mode, or a manual switch). */
  app.post("/processing/apply", async (req) => {
    const { state } = z.object({ state: z.enum(["busy", "normal"]) }).parse(req.body);
    const ev = await evaluate((await report()).profile);
    await applyProcessing(state, `applied by hand: ${ev.reason}`, false);
    return report(true);
  });
}
