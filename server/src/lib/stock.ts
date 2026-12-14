import { db } from "./db.js";
import { boxForOrder, normBoxName } from "./boxes.js";
import { moveSupplies } from "./supplies.js";

export type Tx = Parameters<Parameters<typeof db.$transaction>[0]>[0];

/**
 * Orders riding along in another order's package (shipWith) share its label:
 * once the main order's label is bought, theirs counts as bought too.
 */
export async function syncPackageLabels() {
  const riders = await db.order.findMany({ where: { shipWith: { not: null }, labelBought: false, status: { not: "SHIPPED" } }, select: { id: true, shipWith: true } });
  if (!riders.length) return 0;
  const mains = new Map(
    (await db.order.findMany({ where: { etsyOrderId: { in: riders.map((r) => r.shipWith!) }, labelBought: true }, select: { etsyOrderId: true, labelBoughtAt: true } })).map((m) => [m.etsyOrderId, m]),
  );
  let n = 0;
  for (const r of riders) {
    const m = mains.get(r.shipWith!);
    if (!m) continue;
    await db.order.update({ where: { id: r.id }, data: { labelBought: true, labelBoughtAt: m.labelBoughtAt ?? new Date() } });
    n++;
  }
  return n;
}

/**
 * Packing is when stock actually leaves the shelf: the order's parts and one
 * of its box (and its share of packing supplies) come off (sign -1), or go back on when un-packing (sign +1).
 */
export async function moveStock(tx: Tx, orderId: string, sign: 1 | -1) {
  const order = await tx.order.findUniqueOrThrow({ where: { id: orderId }, include: { parts: { include: { part: true } } } });
  for (const p of order.parts) {
    await tx.part.update({ where: { id: p.partId }, data: { onHand: { increment: sign * p.quantity } } });
  }
  const boxName = boxForOrder(order);
  if (boxName) {
    const box = (await tx.box.findMany()).find((b) => normBoxName(b.name) === normBoxName(boxName));
    if (box) await tx.box.update({ where: { id: box.id }, data: { onHand: { increment: sign } } });
  }
  // Labels, tape, pouches…: once per package (an order riding in another's box uses none).
  if (!order.shipWith && !order.digital) await moveSupplies(tx, boxName, sign);
}

