import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { cancelPlate, getQueue, logPrint, markDone, markStarted, rebuildQueue } from "../scheduler/queue.js";

const logPrintSchema = z.object({
  startedAt: z.coerce.date().optional(),
  printerId: z.string().nullable().optional(),
  printMinutes: z.number().optional(),
  forOrders: z.string().optional(),
  parts: z.array(z.object({ partId: z.string(), quantity: z.number().int().positive().max(500) })).min(1).max(30),
});

export default async function queueRoutes(app: FastifyInstance) {
  app.get("/queue", async () => getQueue());

  app.post("/queue/rebuild", async () => rebuildQueue());

  app.post("/queue/:id/start", async (req) => {
    const { id } = req.params as { id: string };
    const body = z
      .object({
        startedAt: z.coerce.date().optional(),
        parts: z.array(z.object({ partId: z.string(), quantity: z.number().int().min(0).max(500) })).optional(),
        printMinutes: z.number().positive().max(10_000).optional(),
      })
      .parse(req.body ?? {});
    return markStarted(id, body.startedAt, { parts: body.parts, printMinutes: body.printMinutes });
  });

  app.post("/queue/:id/done", async (req) => {
    const { id } = req.params as { id: string };
    const body = z.object({ doneAt: z.coerce.date().optional() }).parse(req.body ?? {});
    return markDone(id, body.doneAt);
  });

  app.post("/queue/:id/cancel", async (req) => {
    const { id } = req.params as { id: string };
    const body = z
      .object({ kept: z.array(z.object({ partId: z.string(), quantity: z.number().int().min(0).max(500) })).optional() })
      .parse(req.body ?? {});
    return cancelPlate(id, body.kept);
  });

  app.post("/queue/log-print", async (req, reply) => {
    const data = logPrintSchema.parse(req.body);
    const result = await logPrint(data);
    reply.code(201);
    return result;
  });
}
