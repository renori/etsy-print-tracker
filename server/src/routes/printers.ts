import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { db } from "../lib/db.js";
import { rebuildQueue } from "../scheduler/queue.js";
import { applyDepreciation, depreciationReport } from "../lib/depreciation.js";

const money = z.number().min(0).max(1_000_000).nullable().optional();
const create = z.object({
  name: z.string().min(1),
  active: z.boolean().default(true),
  notes: z.string().nullable().optional(),
  purchasePrice: money,
  resaleValue: money,
  lifeYears: z.number().positive().max(50).nullable().optional(),
  hoursPerYear: z.number().positive().max(8_784).nullable().optional(),
  wearPerHour: z.number().min(0).max(100).nullable().optional(),
});
const update = create.partial();

export default async function printerRoutes(app: FastifyInstance) {
  app.get("/printers", async () => db.printer.findMany({ orderBy: { name: "asc" } }));

  app.get("/printers/depreciation", async () => depreciationReport());

  /** Turn automatic part depreciation on/off; turning it on updates the parts now. */
  app.post("/printers/depreciation", async (req) => {
    const { auto } = z.object({ auto: z.boolean() }).parse(req.body);
    await db.scheduleSettings.upsert({ where: { id: 1 }, create: { id: 1, depreciationAuto: auto }, update: { depreciationAuto: auto } });
    const updated = await applyDepreciation();
    return { ...(await depreciationReport()), updated };
  });

  app.post("/printers", async (req, reply) => {
    const data = create.parse(req.body);
    const row = await db.printer.create({ data });
    await rebuildQueue();
    await applyDepreciation();
    reply.code(201);
    return row;
  });

  app.put("/printers/:id", async (req) => {
    const { id } = req.params as { id: string };
    const data = update.parse(req.body);
    const row = await db.printer.update({ where: { id }, data });
    await rebuildQueue();
    await applyDepreciation();
    return row;
  });

  app.delete("/printers/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    await db.printer.delete({ where: { id } });
    await rebuildQueue();
    await applyDepreciation();
    reply.code(204);
  });
}
