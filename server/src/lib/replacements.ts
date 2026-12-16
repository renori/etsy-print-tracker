import { db } from "./db.js";
import { rebuildQueue } from "../scheduler/queue.js";
import { moveStock } from "./stock.js";

const isEtsyId = (id: string) => /^\d+$/.test(id);

/**
 * Cancels an unshipped replacement. Its order on Active Orders goes too when
 * it's one made in the tracker (packed parts and box go back on the shelf);
 * an Etsy order is only unlinked, since it has to be canceled on Etsy.
 * Returns what happened to the order.
 */
export async function cancelReplacement(id: string): Promise<{ order: "removed" | "unlinked" | null; orderId?: string }> {
  const r = await db.replacement.findUniqueOrThrow({ where: { id }, include: { order: true } });
  if (r.shipped) throw Object.assign(new Error(`${r.code} already shipped, so it can't be canceled.`), { statusCode: 409 });
  let result: { order: "removed" | "unlinked" | null; orderId?: string } = { order: null };
  await db.$transaction(async (tx) => {
    const o = r.order;
    if (o && o.status !== "SHIPPED") {
      if (isEtsyId(o.etsyOrderId)) {
        await tx.order.update({ where: { id: o.id }, data: { replacementId: null } });
        result = { order: "unlinked", orderId: o.etsyOrderId };
      } else {
        if (o.packed) await moveStock(tx, o.id, 1);
        await tx.order.updateMany({ where: { shipWith: o.etsyOrderId }, data: { shipWith: null } });
        await tx.order.delete({ where: { id: o.id } });
        result = { order: "removed", orderId: o.etsyOrderId };
      }
    }
    await tx.replacement.update({ where: { id }, data: { canceled: true, canceledAt: new Date() } });
  });
  await rebuildQueue();
  return result;
}

/** What deleting a replacement would also remove, for the confirm message. */
export async function deletePreview(id: string) {
  const r = await db.replacement.findUniqueOrThrow({ where: { id }, include: { order: true } });
  const expenses = await db.expense.findMany({ where: { notes: { in: [`Auto-logged COGS for replacement ${r.code}`, `Auto-logged label cost for replacement ${r.code}`] } } });
  return {
    code: r.code,
    order: r.order ? { etsyOrderId: r.order.etsyOrderId, etsy: isEtsyId(r.order.etsyOrderId), packed: r.order.packed, shipped: r.order.status === "SHIPPED" } : null,
    expenses: expenses.length,
    expenseTotal: Math.round(expenses.reduce((n, e) => n + e.cost, 0) * 100) / 100,
  };
}

/**
 * Deletes a replacement completely: its parts list, the expenses it logged
 * (COGS and label), and its tracker-made order (packed, unshipped parts and
 * box go back on the shelf). An Etsy order is kept and just unlinked.
 */
export async function deleteReplacement(id: string) {
  const r = await db.replacement.findUniqueOrThrow({ where: { id }, include: { order: true } });
  await db.$transaction(async (tx) => {
    const o = r.order;
    if (o && !isEtsyId(o.etsyOrderId)) {
      if (o.packed && o.status !== "SHIPPED") await moveStock(tx, o.id, 1);
      await tx.order.updateMany({ where: { shipWith: o.etsyOrderId }, data: { shipWith: null } });
      await tx.order.delete({ where: { id: o.id } });
    }
    await tx.expense.deleteMany({ where: { notes: { in: [`Auto-logged COGS for replacement ${r.code}`, `Auto-logged label cost for replacement ${r.code}`] } } });
    await tx.replacement.delete({ where: { id } }); // an Etsy order's link is cleared by the relation
  });
  await rebuildQueue();
}

/** Undo a cancel: it counts again (add it back to Active Orders from Replacements if needed). */
export async function uncancelReplacement(id: string) {
  await db.replacement.update({ where: { id }, data: { canceled: false, canceledAt: null } });
  await rebuildQueue();
}

/**
 * Marks a replacement shipped and logs its expenses exactly as the sheet's
 * Replacements tab describes: a COGS line (part cost minus filament cost,
 * x qty) per part, and a shipping line for the label cost, each logged only
 * once. When it shipped as a linked Etsy order (viaOrder), the label stays
 * with that order instead.
 */
export async function shipReplacement(id: string, opts: { shippedAt?: Date; labelCost?: number; viaOrder?: string } = {}) {
  const shippedAt = opts.shippedAt ?? new Date();
    const replacement = await db.replacement.findUniqueOrThrow({ where: { id }, include: { parts: { include: { part: true } } } });

    await db.$transaction(async (tx) => {
      const data: Record<string, unknown> = { shipped: true, shippedAt };
      if (opts.labelCost !== undefined) data.labelCost = opts.labelCost;

      if (!replacement.cogsLoggedAt) {
        for (const p of replacement.parts) {
          const cogs = (p.part.cost - p.part.filamentCost) * p.quantity;
          await tx.expense.create({
            data: {
              date: shippedAt,
              item: `Replacement ${replacement.code} — ${p.part.name}`,
              category: "Parts",
              cost: cogs,
              taxYear: shippedAt.getFullYear(),
              scheduleCLine: "Part III COGS – materials",
              deductible: true,
              notes: `Auto-logged COGS for replacement ${replacement.code}`,
            },
          });
        }
        data.cogsLoggedAt = shippedAt;
      }

      const labelCost = opts.labelCost ?? replacement.labelCost;
      if (opts.viaOrder) {
        // The label was bought on the Etsy order: its cost already counts with that order
        // (Completed Orders, Tax Export), so it isn't logged again as an expense here.
        data.labelLoggedAt = shippedAt;
      } else if (labelCost && !replacement.labelLoggedAt) {
        await tx.expense.create({
          data: {
            date: shippedAt,
            item: `Replacement ${replacement.code} — label`,
            vendor: replacement.labelBoughtOn || "Etsy",
            category: "Shipping",
            cost: labelCost,
            taxYear: shippedAt.getFullYear(),
            scheduleCLine: "Line 27a Other – shipping supplies & postage",
            deductible: true,
            notes: `Auto-logged label cost for replacement ${replacement.code}`,
          },
        });
        data.labelLoggedAt = shippedAt;
      }

      await tx.replacement.update({ where: { id }, data });
    });
}

/** Where a replacement's label was bought; its logged label expense follows. */
export async function setLabelBoughtOn(id: string, where: string) {
  const r = await db.replacement.update({ where: { id }, data: { labelBoughtOn: where } });
  await db.expense.updateMany({ where: { notes: `Auto-logged label cost for replacement ${r.code}` }, data: { vendor: where } });
  return r;
}

let chain: Promise<unknown> = Promise.resolve();
/** Runs shipLinkedReplacements after any earlier run finishes (so one is never logged twice). Never throws. */
export function shipLinkedReplacementsSoon() {
  chain = chain.then(shipLinkedReplacements).catch((err) => console.error("[replacements] couldn't ship linked replacements:", err));
  return chain;
}

/**
 * Replacements whose linked Etsy order has shipped (packed here, completed on
 * Etsy, or marked shipped) are marked shipped too. Returns how many.
 */
export async function shipLinkedReplacements(): Promise<number> {
  const orders = await db.order.findMany({
    where: { status: "SHIPPED", replacementId: { not: null }, replacement: { shipped: false, canceled: false } },
    select: { replacementId: true, shippedAt: true, labelCost: true, labelCostSource: true, etsyOrderId: true },
  });
  const isEtsy = (id: string) => /^\d+$/.test(id);
  for (const o of orders)
    await shipReplacement(o.replacementId!, {
      shippedAt: o.shippedAt ?? new Date(),
      // An Etsy order's label counts with that sale; a hand-made order has no sale, so a typed label is the replacement's expense.
      labelCost: isEtsy(o.etsyOrderId) || o.labelCostSource !== "manual" ? undefined : (o.labelCost ?? undefined),
      viaOrder: isEtsy(o.etsyOrderId) ? o.etsyOrderId : undefined,
    });

  // A label cost typed on a hand-made replacement order after it shipped: log it once.
  const late = await db.order.findMany({
    where: { status: "SHIPPED", labelCostSource: "manual", labelCost: { gt: 0 }, replacement: { shipped: true, labelLoggedAt: null } },
    select: { etsyOrderId: true, labelCost: true, shippedAt: true, replacement: { select: { id: true, code: true, labelBoughtOn: true } } },
  });
  for (const o of late) {
    if (isEtsy(o.etsyOrderId) || !o.replacement) continue;
    const at = o.shippedAt ?? new Date();
    await db.$transaction([
      db.expense.create({
        data: {
          date: at,
          item: `Replacement ${o.replacement.code} — label`,
          vendor: o.replacement.labelBoughtOn || "Etsy",
          category: "Shipping",
          cost: o.labelCost!,
          taxYear: at.getFullYear(),
          scheduleCLine: "Line 27a Other – shipping supplies & postage",
          deductible: true,
          notes: `Auto-logged label cost for replacement ${o.replacement.code}`,
        },
      }),
      db.replacement.update({ where: { id: o.replacement.id }, data: { labelCost: o.labelCost, labelLoggedAt: at } }),
    ]);
  }
  if (orders.length) await rebuildQueue();
  return orders.length + late.length;
}
