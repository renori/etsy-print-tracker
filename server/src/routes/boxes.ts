import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { db } from "../lib/db.js";
import { registerCrud } from "../lib/crud.js";
import { burnReport } from "../lib/supplies.js";

const create = z.object({
  name: z.string().min(1),
  onHand: z.number().int().default(0),
  reorderAt: z.number().int().nullable().optional(),
  costEach: z.number().nullable().optional(),
  weightOz: z.number().nonnegative().nullable().optional(),
  quoteWeightOz: z.number().positive().nullable().optional(),
  packSize: z.number().int().positive().nullable().optional(),
  leadDays: z.number().int().min(0).max(120).nullable().optional(),
  notes: z.string().nullable().optional(),
});
const update = create.partial();

const supplyCreate = z.object({
  name: z.string().min(1),
  unit: z.string().nullable().optional(),
  onHand: z.number().default(0),
  packagesPerUnit: z.number().positive().default(1),
  onlyFor: z.string().nullable().optional(),
  packSize: z.number().positive().nullable().optional(),
  leadDays: z.number().int().min(0).max(120).nullable().optional(),
  notes: z.string().nullable().optional(),
});

export default async function boxRoutes(app: FastifyInstance) {
  registerCrud(app, "/boxes", db.box, { create, update }, { orderBy: { name: "asc" } });
  registerCrud(app, "/supplies", db.supply, { create: supplyCreate, update: supplyCreate.partial() }, { orderBy: { name: "asc" } });

  app.get("/supplies/burn", async (req) => {
    const q = z.object({ days: z.coerce.number().int().min(7).max(365).optional() }).parse(req.query ?? {});
    return burnReport(new Date(), q.days);
  });

  /** A delivery arrived: add packs to a box or supply. */
  app.post("/supplies/restock", async (req) => {
    const b = z.object({ kind: z.enum(["box", "supply"]), id: z.string(), amount: z.number().positive().max(100_000) }).parse(req.body);
    if (b.kind === "box") await db.box.update({ where: { id: b.id }, data: { onHand: { increment: Math.round(b.amount) } } });
    else await db.supply.update({ where: { id: b.id }, data: { onHand: { increment: b.amount } } });
    return burnReport();
  });
}
