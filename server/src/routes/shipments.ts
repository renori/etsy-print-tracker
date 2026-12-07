import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { db } from "../lib/db.js";
import { dayNames, shipmentPlan } from "../lib/shipments.js";

export default async function shipmentRoutes(app: FastifyInstance) {
  app.get("/shipments", async () => shipmentPlan());

  /** Which weekdays you drop off (0 = Sun … 6 = Sat) and the most items per drop-off. */
  app.put("/shipments/settings", async (req) => {
    const body = z.object({ days: z.array(z.number().int().min(0).max(6)).min(1).max(7).optional(), cap: z.number().int().min(1).max(500).optional() }).parse(req.body);
    const data = { ...(body.days ? { postOfficeDays: dayNames([...new Set(body.days)].sort()) } : {}), ...(body.cap ? { shipmentCap: body.cap } : {}) };
    await db.scheduleSettings.upsert({ where: { id: 1 }, create: { id: 1, ...data }, update: data });
    return shipmentPlan();
  });
}
