import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { db } from "../lib/db.js";
import { applyQuantities, stockReport, stockSettings } from "../etsy/stock.js";
import { isEtsyConnected } from "../etsy/client.js";

const combo = z.array(z.object({ name: z.string(), value: z.string() }));

export default async function etsyStockRoutes(app: FastifyInstance) {
  app.get("/etsy-stock", async () => stockReport());

  app.put("/etsy-stock/settings", async (req) => {
    const data = z
      .object({
        bufferDays: z.number().int().min(1).max(90),
        minQty: z.number().int().min(0).max(999),
        surgeFactor: z.number().min(1).max(5),
        topUpAt: z.number().min(0.1).max(1),
      })
      .partial()
      .parse(req.body);
    await stockSettings();
    await db.etsyStockSettings.update({ where: { id: 1 }, data });
    return stockReport();
  });

  app.put("/etsy-stock/parts/:id", async (req) => {
    const { id } = req.params as { id: string };
    const data = z.object({ stockRule: z.enum(["buffer", "capped"]), weeklyPrintHours: z.number().positive().max(168).nullable() }).partial().parse(req.body);
    await db.part.update({ where: { id }, data });
    return stockReport();
  });

  app.put("/etsy-stock/listings/:id", async (req) => {
    const { id } = req.params as { id: string };
    const { watchOnly, hidden } = z.object({ watchOnly: z.boolean(), hidden: z.boolean() }).partial().parse(req.body);
    await db.etsyListing.update({ where: { listingId: id }, data: { stockWatchOnly: watchOnly, hidden } });
    return stockReport();
  });

  /** Sets quantities on one listing; `changes` = [] applies every suggestion (all listings when listingId is blank). */
  app.post("/etsy-stock/apply", async (req) => {
    const body = z.object({ listingId: z.string().optional(), changes: z.array(z.object({ combo, quantity: z.number().int().min(0).max(999) })).default([]) }).parse(req.body);
    if (!(await isEtsyConnected())) throw Object.assign(new Error("Connect Etsy first."), { statusCode: 409 });
    let groups: { listingId: string; changes: { combo: z.infer<typeof combo>; quantity: number }[] }[];
    if (body.listingId && body.changes.length) groups = [{ listingId: body.listingId, changes: body.changes }];
    else {
      const r = await stockReport();
      const todo = r.options.filter((o) => o.suggest != null && (!body.listingId || o.listingId === body.listingId));
      groups = [...new Set(todo.map((o) => o.listingId))].map((id) => ({
        listingId: id,
        changes: todo.filter((o) => o.listingId === id).map((o) => ({ combo: o.combo, quantity: o.suggest! })),
      }));
    }
    const results = [];
    for (const g of groups) {
      try {
        results.push({ listingId: g.listingId, ...(await applyQuantities(g.listingId, g.changes)) });
      } catch (err) {
        results.push({ listingId: g.listingId, ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    }
    return { results, report: await stockReport() };
  });
}
