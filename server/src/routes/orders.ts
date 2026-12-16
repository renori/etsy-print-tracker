import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { db } from "../lib/db.js";
import { ORDER_STATUS, ORDER_STATUSES } from "../lib/constants.js";
import { rebuildQueue, stockAllocation } from "../scheduler/queue.js";
import { boxForOrder, volume } from "../lib/boxes.js";
import { moveStock } from "../lib/stock.js";
import { productionFor, profit, refreshLabelEstimates } from "../lib/financials.js";
import { quoteContext } from "../lib/exportRate.js";
import { relinkOpenOrders } from "../lib/orderLines.js";
import { estimateSale, saleEstimateContext } from "../lib/saleEstimate.js";

const partSchema = z.object({ partId: z.string(), quantity: z.number().int().positive() });
const create = z.object({
  etsyOrderId: z.string().min(1),
  buyerName: z.string().min(1),
  orderedAt: z.coerce.date(),
  shipTarget: z.coerce.date().nullable().optional(),
  etsyShipBy: z.coerce.date().nullable().optional(),
  itemsRaw: z.string(),
  status: z.enum(ORDER_STATUSES as [string, ...string[]]).default("NEEDS_PRINTING"),
  packageType: z.string().nullable().optional(),
  parts: z.array(partSchema).default([]),
});
const update = create.partial().extend({
  parts: z.array(partSchema).optional(),
  /** Link this order to a replacement it ships (null = unlink). */
  replacementId: z.string().nullable().optional(),
  packed: z.boolean().optional(),
  labelBought: z.boolean().optional(),
  readyBy: z.coerce.date().nullable().optional(),
  shippedAt: z.coerce.date().nullable().optional(),
  carrier: z.string().nullable().optional(),
  trackingNumber: z.string().nullable().optional(),
  orderTotal: z.number().nullable().optional(),
  etsyGross: z.number().nullable().optional(),
  salesTax: z.number().nullable().optional(),
  etsyFees: z.number().nullable().optional(),
  etsyEarnings: z.number().nullable().optional(),
  labelCost: z.number().nullable().optional(),
  shipWeightOz: z.number().positive().nullable().optional(),
  productionCost: z.number().nullable().optional(),
  laborMinutes: z.number().nullable().optional(),
  netProfit: z.number().nullable().optional(),
  margin: z.number().nullable().optional(),
});

type Quoter = Awaited<ReturnType<typeof quoteContext>>;
/** Adds the order's box, packed weight and (going abroad) its Simple Export Rate quote. */
const ORDER_INCLUDE = { parts: { include: { part: true } }, replacement: { select: { id: true, code: true, buyerName: true, shipped: true } } } as const;

type EstCtx = Awaited<ReturnType<typeof saleEstimateContext>>;
/** Adds the order's box, packed weight, Simple Export quote (abroad) and, while open, its estimated net. */
function withBox<T extends Parameters<Quoter["quote"]>[0] & Parameters<typeof estimateSale>[0]>(order: T, ctx: Quoter, est?: EstCtx) {
  const q = ctx.quote(order);
  return { ...order, boxName: boxForOrder(order), ...q, saleEstimate: est ? estimateSale(order, est, q.exportQuote) : null };
}

/** The given orders plus every order sharing a package with them. */
async function withPackageMates(ids: string[]): Promise<string[]> {
  const picked = await db.order.findMany({ where: { id: { in: ids } }, select: { etsyOrderId: true, shipWith: true } });
  const mains = [...new Set(picked.map((o) => o.shipWith ?? o.etsyOrderId))];
  const mates = await db.order.findMany({ where: { OR: [{ etsyOrderId: { in: mains } }, { shipWith: { in: mains } }] }, select: { id: true } });
  return [...new Set([...ids, ...mates.map((m) => m.id)])];
}

export default async function orderRoutes(app: FastifyInstance) {
  app.get("/orders", async (req) => {
    const q = z.object({ status: z.string().optional() }).parse(req.query);
    const rows = await db.order.findMany({
      where: q.status ? { status: q.status } : undefined,
      include: ORDER_INCLUDE,
      orderBy: { orderedAt: "desc" },
    });
    const [ctx, est, alloc] = await Promise.all([quoteContext(), saleEstimateContext(), stockAllocation()]);
    return rows.map((o) => ({ ...withBox(o, ctx, est), shortage: alloc.get(o.id)?.short ?? [] }));
  });

  app.get("/orders/:id", async (req) => {
    const { id } = req.params as { id: string };
    return withBox(await db.order.findUniqueOrThrow({ where: { id }, include: ORDER_INCLUDE }), await quoteContext());
  });

  app.post("/orders", async (req, reply) => {
    const { parts, ...rest } = create.parse(req.body);
    const row = await db.order.create({ data: { ...rest, parts: { create: parts } }, include: { parts: true } });
    await rebuildQueue();
    reply.code(201);
    return row;
  });

  app.put("/orders/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    const { parts: pickedParts, packed, labelBought, replacementId, ...rest } = update.parse(req.body);
    const existing = await db.order.findUniqueOrThrow({ where: { id }, include: { parts: true } });
    let parts = pickedParts;
    let link: { replacementId?: string | null; partsManual?: boolean } = {};

    if (replacementId !== undefined && replacementId !== existing.replacementId) {
      if (replacementId) {
        const r = await db.replacement.findUnique({ where: { id: replacementId }, include: { parts: true, order: { select: { id: true, etsyOrderId: true } } } });
        if (!r) return reply.code(404).send({ error: "That replacement no longer exists." });
        if (r.order && r.order.id !== id) return reply.code(409).send({ error: `${r.code} is already linked to Etsy order #${r.order.etsyOrderId}.` });
        // The order ships the replacement's parts (unless they're already off the shelf).
        if (!existing.packed && !parts) parts = r.parts.map((p) => ({ partId: p.partId, quantity: p.quantity }));
      }
      link = { replacementId };
    }
    if (parts && existing.packed) return reply.code(409).send({ error: "This order is already packed: un-pack it first to change its parts." });
    if (parts) link.partsManual = true;
    // Ready picked by hand sticks (you know it's on the shelf); picking anything else hands it back to the stock count.
    const handReady = rest.status !== undefined ? { readyByHand: rest.status === ORDER_STATUS.READY_FROM_STOCK || rest.status === ORDER_STATUS.READY_LABEL_BOUGHT } : {};

    await db.$transaction(async (tx) => {
      if (parts) {
        await tx.orderPart.deleteMany({ where: { orderId: id } });
      }
      await tx.order.update({
        where: { id },
        data: {
          ...rest,
          ...link,
          ...handReady,
          ...(packed !== undefined ? { packed } : {}),
          ...(labelBought !== undefined && labelBought !== existing.labelBought ? { labelBought, labelBoughtAt: labelBought ? new Date() : null } : {}),
          ...(parts ? { parts: { create: parts } } : {}),
        },
      });

      // A label bought (or un-ticked) for one order in a package goes for the whole package.
      if (labelBought !== undefined && labelBought !== existing.labelBought && (existing.shipWith || (await tx.order.count({ where: { shipWith: existing.etsyOrderId } })))) {
        const mainId = existing.shipWith ?? existing.etsyOrderId;
        await tx.order.updateMany({
          where: { id: { not: id }, status: { not: ORDER_STATUS.SHIPPED }, OR: [{ shipWith: mainId }, { etsyOrderId: mainId }] },
          data: { labelBought, labelBoughtAt: labelBought ? new Date() : null },
        });
      }
      if (packed !== undefined && packed !== existing.packed) {
        await moveStock(tx, id, packed ? -1 : 1);
        // Orders in the same package are packed (or un-packed) together.
        const mates = await tx.order.findMany({
          where: { id: { not: id }, packed: !packed, status: { not: ORDER_STATUS.SHIPPED }, OR: [{ shipWith: existing.shipWith ?? existing.etsyOrderId }, { etsyOrderId: existing.shipWith ?? "\u0000" }] },
        });
        for (const m of mates) {
          await tx.order.update({ where: { id: m.id }, data: { packed } });
          await moveStock(tx, m.id, packed ? -1 : 1);
        }
      }
    });

    if (rest.labelCost !== undefined) {
      // Typed in = always kept; cleared = the next sync estimates it again.
      const o = await db.order.update({ where: { id }, data: { labelCostSource: rest.labelCost == null ? null : "manual", labelCostNote: null } });
      await db.order.update({ where: { id }, data: profit(o) });
    }
    if (rest.shipWeightOz !== undefined) await refreshLabelEstimates();
    await rebuildQueue();
    return withBox(await db.order.findUniqueOrThrow({ where: { id }, include: ORDER_INCLUDE }), await quoteContext());
  });

  /** Drop hand-picked parts and go back to whatever the Listing Map links. */
  app.post("/orders/:id/auto-parts", async (req, reply) => {
    const { id } = req.params as { id: string };
    const o = await db.order.findUniqueOrThrow({ where: { id } });
    if (o.packed) return reply.code(409).send({ error: "This order is already packed: un-pack it first to change its parts." });
    await db.$transaction([db.orderPart.deleteMany({ where: { orderId: id } }), db.order.update({ where: { id }, data: { partsManual: false } })]);
    await relinkOpenOrders();
    await rebuildQueue();
    return withBox(await db.order.findUniqueOrThrow({ where: { id }, include: ORDER_INCLUDE }), await quoteContext());
  });

  /**
   * Ship several open orders in one package: the one needing the biggest box
   * becomes the main order (that box is the package); the others ride along
   * with no box or label of their own.
   */
  app.post("/orders/consolidate", async (req, reply) => {
    const { ids } = z.object({ ids: z.array(z.string()).min(2).max(20) }).parse(req.body);
    const orders = await db.order.findMany({ where: { id: { in: ids } }, include: { parts: { include: { part: true } } } });
    if (orders.length !== ids.length) return reply.code(404).send({ error: "Some of those orders no longer exist." });
    if (orders.some((o) => o.status === ORDER_STATUS.SHIPPED)) return reply.code(409).send({ error: "Shipped orders can't be combined." });
    if (orders.some((o) => o.packed)) return reply.code(409).send({ error: "Un-pack these orders first, then combine them." });
    // Bring in anything already riding along with these, so a group is never split by accident.
    const own = (o: (typeof orders)[number]) => ({ ...o, shipWith: null });
    const boxed = orders.map((o) => ({ o, box: boxForOrder(own(o)) }));
    boxed.sort((a, b) => volume(b.box ?? "") - volume(a.box ?? "") || a.o.orderedAt.getTime() - b.o.orderedAt.getTime());
    const main = boxed[0];
    await db.$transaction([
      db.order.update({ where: { id: main.o.id }, data: { shipWith: null, ...(main.box ? { packageType: main.box } : {}) } }),
      ...boxed.slice(1).map(({ o }) => db.order.update({ where: { id: o.id }, data: { shipWith: main.o.etsyOrderId } })),
      db.order.updateMany({ where: { shipWith: { in: boxed.slice(1).map(({ o }) => o.etsyOrderId) } }, data: { shipWith: main.o.etsyOrderId } }),
    ]);
    await refreshLabelEstimates();
    await rebuildQueue();
    return { main: main.o.etsyOrderId, box: main.box, combined: boxed.length };
  });

  /** Undo a combine: every order in the group ships on its own again. */
  app.post("/orders/:id/split", async (req) => {
    const { id } = req.params as { id: string };
    const o = await db.order.findUniqueOrThrow({ where: { id } });
    const mainId = o.shipWith ?? o.etsyOrderId;
    await db.order.updateMany({ where: { shipWith: mainId }, data: { shipWith: null } });
    await refreshLabelEstimates();
    await rebuildQueue();
    return { ok: true };
  });

  /**
   * Mark a completed order canceled (or undo it). Canceled: no label or
   * production cost, so its profit is what Etsy left after the refund.
   * restock: its parts and box went back on the shelf.
   */
  app.post("/orders/:id/cancel", async (req, reply) => {
    const { id } = req.params as { id: string };
    const { canceled, restock } = z.object({ canceled: z.boolean(), restock: z.boolean().default(false) }).parse(req.body);
    const o = await db.order.findUniqueOrThrow({ where: { id } });
    if (o.status !== ORDER_STATUS.SHIPPED) return reply.code(409).send({ error: "Only completed orders can be marked canceled; use Remove order for open ones." });
    if (o.canceled === canceled) return { ok: true };
    await db.$transaction(async (tx) => {
      if (canceled && restock) await moveStock(tx, id, 1);
      if (!canceled && o.canceledRestocked) await moveStock(tx, id, -1);
      await tx.order.update({
        where: { id },
        data: canceled
          ? { canceled: true, canceledRestocked: restock, labelCost: 0, labelCostSource: "canceled", labelCostNote: null, productionCost: 0, laborMinutes: 0 }
          : { canceled: false, canceledRestocked: false, labelCost: null, labelCostSource: null, labelCostNote: null },
      });
    });
    let after = await db.order.findUniqueOrThrow({ where: { id } });
    if (!canceled) {
      const prod = await productionFor(id);
      after = await db.order.update({ where: { id }, data: prod });
      await refreshLabelEstimates(); // un-canceled: back to its estimated / known label cost
      after = await db.order.findUniqueOrThrow({ where: { id } });
    }
    await db.order.update({ where: { id }, data: profit(after) });
    await rebuildQueue();
    return { ok: true };
  });

  /** Mark labels bought (or not) for several orders at once, e.g. after buying a batch on Pirate Ship. */
  app.post("/orders/label", async (req) => {
    const { ids: picked, labelBought } = z.object({ ids: z.array(z.string()).min(1).max(500), labelBought: z.boolean().default(true) }).parse(req.body);
    const ids = await withPackageMates(picked);
    const { count } = await db.order.updateMany({
      where: { id: { in: ids }, labelBought: !labelBought, status: { not: ORDER_STATUS.SHIPPED } },
      data: { labelBought, labelBoughtAt: labelBought ? new Date() : null },
    });
    await rebuildQueue();
    return { changed: count };
  });

  /** Pack (or un-pack) several orders at once; orders already in that state are skipped. */
  app.post("/orders/pack", async (req) => {
    const { ids: picked, packed } = z.object({ ids: z.array(z.string()).min(1).max(500), packed: z.boolean().default(true) }).parse(req.body);
    const ids = await withPackageMates(picked);
    const targets = await db.order.findMany({ where: { id: { in: ids }, packed: !packed, status: { not: ORDER_STATUS.SHIPPED } } });
    await db.$transaction(async (tx) => {
      for (const o of targets) {
        await tx.order.update({ where: { id: o.id }, data: { packed } });
        await moveStock(tx, o.id, packed ? -1 : 1);
      }
    });
    await rebuildQueue();
    return { changed: targets.length, skipped: ids.length - targets.length };
  });

  /** After a drop-off: mark orders shipped so they move to Completed Orders. */
  app.post("/orders/ship", async (req) => {
    const { ids: picked } = z.object({ ids: z.array(z.string()).min(1).max(500) }).parse(req.body);
    const ids = await withPackageMates(picked);
    const now = new Date();
    const { count } = await db.order.updateMany({
      where: { id: { in: ids }, status: { not: ORDER_STATUS.SHIPPED } },
      data: { status: ORDER_STATUS.SHIPPED },
    });
    await db.order.updateMany({ where: { id: { in: ids }, shippedAt: null }, data: { shippedAt: now } });
    await rebuildQueue();
    return { shipped: count };
  });

  /** Remove an order (e.g. one Etsy never completed). Stock already packed for it goes back on the shelf. */
  app.delete("/orders/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    await db.$transaction(async (tx) => {
      const o = await tx.order.findUniqueOrThrow({ where: { id } });
      if (o.packed && o.status !== ORDER_STATUS.SHIPPED) await moveStock(tx, id, 1);
      await tx.order.updateMany({ where: { shipWith: o.etsyOrderId }, data: { shipWith: null } }); // its package mates ship on their own
      await tx.order.delete({ where: { id } });
      // Removing a replacement's own (tracker-made) order cancels the replacement, or it would just be queued to print again.
      if (o.replacementId && !/^\d+$/.test(o.etsyOrderId))
        await tx.replacement.updateMany({ where: { id: o.replacementId, shipped: false }, data: { canceled: true, canceledAt: new Date() } });
    });
    await rebuildQueue();
    reply.code(204);
  });
}
