import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { db } from "../lib/db.js";
import { forecastReport } from "../lib/forecast.js";

export default async function forecastRoutes(app: FastifyInstance) {
  app.get("/forecast", async () => forecastReport());

  app.put("/forecast/settings", async (req) => {
    const { coverDays } = z.object({ coverDays: z.number().int().min(1).max(60) }).parse(req.body);
    await db.forecastSettings.upsert({ where: { id: 1 }, create: { id: 1, coverDays }, update: { coverDays } });
    return forecastReport();
  });
}
