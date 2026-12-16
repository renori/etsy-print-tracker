import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { db } from "../lib/db.js";
import { cancelReplacement, deletePreview, deleteReplacement, setLabelBoughtOn, shipReplacement, uncancelReplacement } from "../lib/replacements.js";
import { rebuildQueue } from "../scheduler/queue.js";

const partSchema = z.object({ partId: z.string(), quantity: z.number().int().positive() });
const create = z.object({
  code: z.string().trim().min(1),
  originalOrderId: z.string().nullable().optional(),
  buyerName: z.string().trim().min(1),
  requestedAt: z.coerce.date(),
  shipByTarget: z.coerce.date().nullable().optional(),
  notes: z.string().nullable().optional(),
  labelCost: z.number().nullable().optional(),
  labelBoughtOn: z.enum(["Etsy", "Pirate Ship", "Other"]).optional(),
  parts: z.array(partSchema).min(1),
});
const update = create.partial().extend({ parts: z.array(partSchema).optional() });
/** New replacements: code and buyer can be left out (next code; buyer from the original order). */
const createInput = create.extend({
  code: z.string().trim().optional(),
  buyerName: z.string().trim().optional(),
  /** Also put an order on Active Orders for it, to print, pack and ship like any other. */
  createOrder: z.boolean().default(false),
});

const pad = (n: number) => String(n).padStart(2, "0");
/**
 * Next code in the shop's pattern, R-MMDD-N: the request date, then 1, 2, 3...
 * for each replacement made that day (skipping any code already used).
 */
export async function nextReplacementCode(date: Date) {
  const prefix = `R-${pad(date.getMonth() + 1)}${pad(date.getDate())}-`;
  const used = new Set(
    [
      ...(await db.replacement.findMany({ where: { code: { startsWith: prefix } }, select: { code: true } })).map((r) => r.code),
      ...(await db.order.findMany({ where: { etsyOrderId: { startsWith: prefix } }, select: { etsyOrderId: true } })).map((o) => o.etsyOrderId),
    ].map((c) => c.toUpperCase()),
  );
  let n = 1;
  while (used.has(`${prefix}${n}`)) n++;
  return `${prefix}${n}`;
}

type Tx = Parameters<Parameters<typeof db.$transaction>[0]>[0];
/** An order on Active Orders that ships this replacement: named after its code, with its parts. */
async function createReplacementOrder(
  tx: Tx,
  r: { id: string; code: string; buyerName: string; requestedAt: Date; shipByTarget: Date | null; originalOrderId: string | null; parts: { partId: string; quantity: number; part: { name: string } }[] },
  original: { shipCountry: string | null; packageType: string | null } | null,
) {
  await tx.order.create({
    data: {
      etsyOrderId: r.code, // not an Etsy number, so Etsy sync leaves it alone
      buyerName: r.buyerName,
      orderedAt: r.requestedAt,
      etsyShipBy: r.shipByTarget ?? null,
      itemsRaw: `Replacement ${r.code}${r.originalOrderId ? ` for order #${r.originalOrderId}` : ""}\n${r.parts.map((p) => `${p.quantity}× ${p.part.name}`).join("\n")}`,
      shipCountry: original?.shipCountry ?? null,
      packageType: original?.packageType ?? null,
      partsManual: true,
      replacementId: r.id,
      parts: { create: r.parts.map((p) => ({ partId: p.partId, quantity: p.quantity })) },
    },
  });
}

export default async function replacementRoutes(app: FastifyInstance) {
  app.get("/replacements", async () =>
    db.replacement.findMany({ include: { parts: { include: { part: true } }, order: { select: { id: true, etsyOrderId: true, status: true, netProfit: true, labelCost: true } } } }),
  );

  app.post("/replacements/:id/label-bought-on", async (req) => {
    const { id } = req.params as { id: string };
    const body = z.object({ where: z.enum(["Etsy", "Pirate Ship", "Other"]) }).parse(req.body);
    return setLabelBoughtOn(id, body.where);
  });

  /** Put an existing, unshipped replacement on Active Orders (e.g. one made before this option existed). */
  app.post("/replacements/:id/order", async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = z.object({ shipByTarget: z.coerce.date().nullable().optional() }).parse(req.body ?? {});
    const r = await db.replacement.findUnique({ where: { id }, include: { parts: { include: { part: true } }, order: true } });
    if (!r) return reply.code(404).send({ error: "That replacement no longer exists." });
    if (r.shipped) return reply.code(409).send({ error: `${r.code} is already shipped.` });
    if (r.canceled) return reply.code(409).send({ error: `${r.code} is canceled. Undo the cancel first.` });
    if (r.order) return reply.code(409).send({ error: `${r.code} is already on Active Orders (order ${r.order.etsyOrderId}).` });
    if (await db.order.findUnique({ where: { etsyOrderId: r.code } }))
      return reply.code(409).send({ error: `An order named ${r.code} already exists: link it from its card on Active Orders instead.` });
    const original = r.originalOrderId ? await db.order.findUnique({ where: { etsyOrderId: r.originalOrderId.trim() } }) : null;
    await db.$transaction(async (tx) => {
      if (body.shipByTarget !== undefined) await tx.replacement.update({ where: { id }, data: { shipByTarget: body.shipByTarget } });
      await createReplacementOrder(tx, { ...r, shipByTarget: body.shipByTarget ?? r.shipByTarget }, original);
    });
    await rebuildQueue();
    reply.code(201);
    return db.replacement.findUniqueOrThrow({ where: { id }, include: { parts: { include: { part: true } }, order: { select: { id: true, etsyOrderId: true, status: true } } } });
  });

  app.get("/replacements/next-code", async (req) => {
    const { date } = z.object({ date: z.coerce.date().optional() }).parse(req.query);
    return { code: await nextReplacementCode(date ?? new Date()) };
  });

  app.post("/replacements", async (req, reply) => {
    const { parts, createOrder, code: givenCode, buyerName: givenBuyer, ...rest } = createInput.parse(req.body);
    const original = rest.originalOrderId ? await db.order.findUnique({ where: { etsyOrderId: rest.originalOrderId.trim() } }) : null;
    const buyerName = givenBuyer || original?.buyerName;
    if (!buyerName) return reply.code(400).send({ error: "Add the buyer's name (or an original order # the tracker knows)." });
    const code = givenCode || (await nextReplacementCode(rest.requestedAt));
    if ((await db.replacement.findUnique({ where: { code } })) || (await db.order.findUnique({ where: { etsyOrderId: code } })))
      return reply.code(409).send({ error: `${code} is already used. Pick another code.` });

    const row = await db.$transaction(async (tx) => {
      const r = await tx.replacement.create({ data: { ...rest, code, buyerName, parts: { create: parts } }, include: { parts: { include: { part: true } } } });
      if (createOrder) await createReplacementOrder(tx, r, original);
      return r;
    });
    await rebuildQueue();
    reply.code(201);
    return row;
  });

  app.put("/replacements/:id", async (req) => {
    const { id } = req.params as { id: string };
    const { parts, ...rest } = update.parse(req.body);
    const row = await db.$transaction(async (tx) => {
      if (parts) await tx.replacementPart.deleteMany({ where: { replacementId: id } });
      return tx.replacement.update({
        where: { id },
        data: { ...rest, ...(parts ? { parts: { create: parts } } : {}) },
        include: { parts: true },
      });
    });
    await rebuildQueue();
    return row;
  });

  /**
   * Marks a replacement shipped and logs its expenses exactly as the sheet's
   * Replacements tab describes: a COGS line (part cost minus filament cost,
   * × qty) per part, and a shipping line for the label cost — each logged
   * only once (clear *LoggedAt to let it log again).
   */
  app.post("/replacements/:id/ship", async (req) => {
    const { id } = req.params as { id: string };
    const body = z
      .object({ shippedAt: z.coerce.date().optional(), labelCost: z.number().optional(), labelBoughtOn: z.enum(["Etsy", "Pirate Ship", "Other"]).optional() })
      .parse(req.body ?? {});
    if (body.labelBoughtOn) await db.replacement.update({ where: { id: (req.params as { id: string }).id }, data: { labelBoughtOn: body.labelBoughtOn } });
    const shippedAt = body.shippedAt ?? new Date();

    await shipReplacement(id, { shippedAt, labelCost: body.labelCost });

    await rebuildQueue();
    return db.replacement.findUniqueOrThrow({ where: { id }, include: { parts: { include: { part: true } }, order: { select: { id: true, etsyOrderId: true, status: true } } } });
  });

  app.post("/replacements/:id/cancel", async (req) => cancelReplacement((req.params as { id: string }).id));

  app.post("/replacements/:id/uncancel", async (req) => {
    await uncancelReplacement((req.params as { id: string }).id);
    return { ok: true };
  });

  app.get("/replacements/:id/delete-preview", async (req) => deletePreview((req.params as { id: string }).id));

  app.delete("/replacements/:id", async (req, reply) => {
    await deleteReplacement((req.params as { id: string }).id);
    reply.code(204);
  });
}
