import { db } from "../lib/db.js";
import { ORDER_STATUS } from "../lib/constants.js";
import { packPlates, PartInfo, Recipe } from "./plates.js";
import { FixedPlate, schedulePlates } from "./schedule.js";
import { addMinutes } from "./time.js";
import { applyDepreciationSoon } from "../lib/depreciation.js";

/**
 * Parts still needed across every unpacked open order + unshipped replacement,
 * keyed by partId. Packed orders are excluded: packing already took their parts
 * off the shelf count, so counting them again would schedule reprints.
 */
async function neededQuantities(): Promise<Map<string, number>> {
  const need = new Map<string, number>();
  const orders = await db.order.findMany({
    where: { status: { not: ORDER_STATUS.SHIPPED }, packed: false, awaitingPayment: false },
    include: { parts: true },
  });
  for (const o of orders) for (const p of o.parts) need.set(p.partId, (need.get(p.partId) ?? 0) + p.quantity);

  const replacements = await db.replacement.findMany({ where: { shipped: false, canceled: false, order: null }, include: { parts: true } });
  for (const r of replacements) for (const p of r.parts) need.set(p.partId, (need.get(p.partId) ?? 0) + p.quantity);

  return need;
}

/** On hand + needed + printing-now + still-to-print, per part — what the "Printed Stock" tab showed. */
export async function printedStockReport() {
  const parts = await db.part.findMany({ orderBy: { name: "asc" } });
  const needed = await neededQuantities();
  const printingNow = new Map<string, number>();
  const inFlight = await db.plateQueueEntry.findMany({ where: { started: true, done: false }, include: { parts: true } });
  for (const e of inFlight) for (const p of e.parts) printingNow.set(p.partId, (printingNow.get(p.partId) ?? 0) + p.quantity);

  return (
    parts
      .map((part) => {
        const need = needed.get(part.id) ?? 0;
        const printing = printingNow.get(part.id) ?? 0;
        const stillToPrint = Math.max(0, need - part.onHand - printing);
        return { part, onHand: part.onHand, needed: need, printingNow: printing, stillToPrint };
      })
      // An inactive part stays listed (and keeps printing) while an open order or plate still involves it.
      .filter((row) => row.part.active || row.needed > 0 || row.printingNow > 0)
  );
}

async function loadRecipes(): Promise<{ recipes: Recipe[]; parts: Map<string, PartInfo> }> {
  const recipeRows = await db.plateRecipe.findMany({ include: { parts: true } });
  // All parts, so an inactive part an order still needs gets its real print time.
  const partRows = await db.part.findMany();
  const parts = new Map(partRows.map((p) => [p.id, { id: p.id, name: p.name, printMinutes: p.printMinutes }]));
  const recipes: Recipe[] = recipeRows.map((r) => ({
    id: r.id,
    name: r.name,
    printerId: r.printerId,
    plateMinutes: r.plateMinutes,
    parts: r.parts.map((p) => ({ partId: p.partId, maxCount: p.maxCount })),
  }));
  return { recipes, parts };
}

/**
 * Recomputes the planned (not-yet-started) portion of the print queue from
 * scratch, leaving started/done plates untouched, and persists it.
 */
export async function rebuildQueue(now: Date = new Date()) {
  const stock = await printedStockReport();
  const demand = new Map<string, number>();
  for (const row of stock) if (row.stillToPrint > 0) demand.set(row.part.id, row.stillToPrint);

  const { recipes, parts } = await loadRecipes();
  const pending = packPlates(demand, recipes, parts);

  const printers = await db.printer.findMany({ where: { active: true } });
  const inFlight = await db.plateQueueEntry.findMany({ where: { started: true, done: false } });
  const fixed: FixedPlate[] = inFlight
    .filter((e) => e.printerId)
    .map((e) => ({
      id: e.id,
      printerId: e.printerId!,
      plannedFinish: addMinutes(e.startedAt ?? e.plannedStart, e.printMinutes),
    }));

  const settingsRow = await db.scheduleSettings.findUnique({ where: { id: 1 } });
  const settings = settingsRow ?? { morningStart: "07:30", morningWindowMinutes: 15, homeTime: "18:00", lastStart: "00:30" };
  const blackouts = await db.blackoutWindow.findMany();

  const scheduled = schedulePlates(
    pending,
    printers.map((p) => p.id),
    fixed,
    settings,
    blackouts,
    now
  );

  await db.$transaction(async (tx) => {
    await tx.plateQueueEntry.deleteMany({ where: { started: false } });
    for (const plate of scheduled) {
      await tx.plateQueueEntry.create({
        data: {
          printerId: plate.printerId,
          label: plate.label,
          plannedStart: plate.plannedStart,
          plannedFinish: plate.plannedFinish,
          printMinutes: plate.minutes,
          started: false,
          done: false,
          manualEntry: false,
          parts: { create: plate.parts.map((p) => ({ partId: p.partId, quantity: p.quantity })) },
        },
      });
    }
  });

  await recomputeOrderReadiness();

  return getQueue();
}

export async function getQueue() {
  return db.plateQueueEntry.findMany({
    where: { done: false },
    include: { parts: { include: { part: true } }, printer: true },
    orderBy: { plannedStart: "asc" },
  });
}

/**
 * Starts a plate. `parts` replaces what's on it (e.g. 4 instead of the 1 the
 * queue asked for, to fill the plate): finishing it adds those counts to stock,
 * and the extras become spare. Print time is rescaled by the parts' print
 * times unless `printMinutes` is given.
 */
export async function markStarted(
  entryId: string,
  startedAt: Date = new Date(),
  change?: { parts?: { partId: string; quantity: number }[]; printMinutes?: number },
) {
  const entry = await db.plateQueueEntry.findUniqueOrThrow({ where: { id: entryId }, include: { parts: { include: { part: true } } } });
  let printMinutes = entry.printMinutes;
  let label = entry.label;
  const parts = change?.parts?.filter((p) => p.quantity > 0);
  if (parts && parts.length) {
    const info = new Map((await db.part.findMany({ where: { id: { in: parts.map((p) => p.partId) } } })).map((p) => [p.id, p]));
    const oldSum = entry.parts.reduce((s, p) => s + p.part.printMinutes * p.quantity, 0);
    const newSum = parts.reduce((s, p) => s + (info.get(p.partId)?.printMinutes ?? 0) * p.quantity, 0);
    printMinutes = change?.printMinutes ?? (oldSum > 0 ? Math.round(entry.printMinutes * (newSum / oldSum)) : Math.round(newSum) || entry.printMinutes);
    label = parts.map((p) => `${p.quantity}× ${info.get(p.partId)?.name ?? p.partId}`).join(" + ");
  } else if (change?.printMinutes) printMinutes = change.printMinutes;

  await db.$transaction(async (tx) => {
    if (parts && parts.length) {
      await tx.plateQueuePart.deleteMany({ where: { entryId } });
      for (const p of parts) await tx.plateQueuePart.create({ data: { entryId, partId: p.partId, quantity: p.quantity } });
    }
    await tx.plateQueueEntry.update({
      where: { id: entryId },
      data: { started: true, startedAt, label, printMinutes, plannedStart: startedAt, plannedFinish: addMinutes(startedAt, printMinutes) },
    });
  });
  return rebuildQueue();
}

export async function markDone(entryId: string, doneAt: Date = new Date()) {
  const entry = await db.plateQueueEntry.findUniqueOrThrow({ where: { id: entryId }, include: { parts: true } });
  await db.$transaction(async (tx) => {
    for (const p of entry.parts) {
      await tx.part.update({ where: { id: p.partId }, data: { onHand: { increment: p.quantity } } });
    }
    await tx.plateQueueEntry.update({ where: { id: entryId }, data: { done: true, doneAt } });
  });
  // More logged print hours can move the measured hourly rates.
  applyDepreciationSoon();
  return rebuildQueue();
}

export interface LogPrintInput {
  startedAt?: Date;
  printerId?: string | null;
  printMinutes?: number;
  parts: { partId: string; quantity: number }[];
  forOrders?: string;
}

/** "Log a Print" — you already started a plate by hand; record it as started and replan around it. */
export async function logPrint(input: LogPrintInput) {
  const startedAt = input.startedAt ?? new Date();
  // The same part picked twice counts once, with the quantities added up.
  const merged = new Map<string, number>();
  for (const p of input.parts) merged.set(p.partId, (merged.get(p.partId) ?? 0) + p.quantity);
  const partsIn = [...merged].map(([partId, quantity]) => ({ partId, quantity }));
  const info = new Map((await db.part.findMany({ where: { id: { in: partsIn.map((p) => p.partId) } } })).map((p) => [p.id, p]));
  const printMinutes = input.printMinutes ?? partsIn.reduce((s, p) => s + (info.get(p.partId)?.printMinutes ?? 0) * p.quantity, 0);
  const label = partsIn.map((p) => `${p.quantity}× ${info.get(p.partId)?.name ?? "part"}`).join(" + ");
  await db.plateQueueEntry.create({
    data: {
      printerId: input.printerId ?? null,
      label,
      plannedStart: startedAt,
      plannedFinish: addMinutes(startedAt, printMinutes),
      printMinutes,
      forOrders: input.forOrders,
      started: true,
      startedAt,
      manualEntry: true,
      parts: { create: partsIn },
    },
  });
  return rebuildQueue();
}

/**
 * A started plate that failed or was stopped. Whatever came off it usable
 * (`kept`, often nothing) goes to stock; the plate is removed and the queue
 * replans, so anything still needed gets scheduled again.
 */
export async function cancelPlate(entryId: string, kept: { partId: string; quantity: number }[] = []) {
  const entry = await db.plateQueueEntry.findUniqueOrThrow({ where: { id: entryId }, include: { parts: true } });
  const onPlate = new Map(entry.parts.map((p) => [p.partId, p.quantity]));
  await db.$transaction(async (tx) => {
    for (const k of kept) {
      // Never more than was on the plate.
      const n = Math.min(k.quantity, onPlate.get(k.partId) ?? 0);
      if (n > 0) await tx.part.update({ where: { id: k.partId }, data: { onHand: { increment: n } } });
    }
    await tx.plateQueueEntry.delete({ where: { id: entryId } });
  });
  return rebuildQueue();
}

export interface Shortage {
  partId: string;
  name: string;
  /** How many this order needs. */
  need: number;
  /** Total on the shelf. */
  onHand: number;
  /** Of those, how many older open orders are already holding. */
  heldByOlder: number;
}

const OPEN_UNPACKED = [ORDER_STATUS.NEEDS_PRINTING, ORDER_STATUS.PRINTING, ORDER_STATUS.READY_FROM_STOCK, ORDER_STATUS.READY_LABEL_BOUGHT] as string[];
const READY = [ORDER_STATUS.READY_FROM_STOCK, ORDER_STATUS.READY_LABEL_BOUGHT] as string[];

/**
 * Hands out shelf stock to unpacked open orders, oldest first. For each order:
 * whether its parts are all covered, and if not, which part is short and why
 * (none on hand, or held by older orders).
 */
export async function stockAllocation(): Promise<Map<string, { covered: boolean; short: Shortage[] }>> {
  const parts = await db.part.findMany({ select: { id: true, name: true, onHand: true } });
  const byId = new Map(parts.map((p) => [p.id, p]));
  const pool = new Map(parts.map((p) => [p.id, p.onHand]));
  // Packed orders already have their parts in the box (not on the shelf), so they're left out.
  const orders = await db.order.findMany({
    where: { packed: false, awaitingPayment: false, status: { in: OPEN_UNPACKED } },
    include: { parts: true },
    orderBy: { orderedAt: "asc" },
  });
  const out = new Map<string, { covered: boolean; short: Shortage[] }>();
  for (const order of orders) {
    const short = order.parts
      .filter((p) => (pool.get(p.partId) ?? 0) < p.quantity)
      .map((p) => {
        const part = byId.get(p.partId);
        const onHand = part?.onHand ?? 0;
        return { partId: p.partId, name: part?.name ?? "Unknown part", need: p.quantity, onHand, heldByOlder: Math.max(0, onHand - (pool.get(p.partId) ?? 0)) };
      });
    const covered = short.length === 0;
    if (covered) for (const p of order.parts) pool.set(p.partId, (pool.get(p.partId) ?? 0) - p.quantity);
    out.set(order.id, { covered, short });
  }
  return out;
}

/**
 * Moves unpacked open orders between "Needs printing" / "Printing" and
 * "Ready" as stock comes and goes (oldest orders get stock first). An order
 * set to Ready by hand stays Ready.
 */
export async function recomputeOrderReadiness() {
  const alloc = await stockAllocation();
  const orders = await db.order.findMany({ where: { id: { in: [...alloc.keys()] } }, select: { id: true, status: true, labelBought: true, readyByHand: true } });
  for (const order of orders) {
    const { covered } = alloc.get(order.id)!;
    let next = order.status;
    if (covered || order.readyByHand) next = order.labelBought ? ORDER_STATUS.READY_LABEL_BOUGHT : ORDER_STATUS.READY_FROM_STOCK;
    else if (READY.includes(order.status)) next = ORDER_STATUS.NEEDS_PRINTING;
    if (next !== order.status) await db.order.update({ where: { id: order.id }, data: { status: next } });
  }

  // Keep "Ready · label bought" / "Ready (from stock)" in step with the label flag on packed orders too.
  await db.order.updateMany({ where: { status: ORDER_STATUS.READY_FROM_STOCK, labelBought: true }, data: { status: ORDER_STATUS.READY_LABEL_BOUGHT } });
  await db.order.updateMany({ where: { status: ORDER_STATUS.READY_LABEL_BOUGHT, labelBought: false }, data: { status: ORDER_STATUS.READY_FROM_STOCK } });
}
