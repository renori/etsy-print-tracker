import test from "node:test";
import assert from "node:assert/strict";
import { planShipments, upcomingShipDates } from "../shipments.js";

const now = new Date(2026, 11, 7, 9, 0); // Mon Dec 7, 9am
const order = (id: string, items: number, shipBy: [number, number], extra: object = {}) => ({
  id,
  etsyOrderId: id,
  buyerName: `B${id}`,
  orderedAt: new Date(2026, 11, 1),
  etsyShipBy: new Date(2026, shipBy[0], shipBy[1], 12),
  shipWith: null as string | null,
  packed: false,
  labelBought: false,
  status: "READY_FROM_STOCK",
  etsyLines: null,
  parts: [{ quantity: items }],
  ...extra,
});

test("drop-offs are the next Mon/Thu at noon, today included when it's still morning", () => {
  const d = upcomingShipDates([1, 4], "12:00 PM", now, 3);
  assert.deepEqual(d.map((x) => `${x.getMonth() + 1}/${x.getDate()} ${x.getHours()}`), ["12/7 12", "12/10 12", "12/14 12"]);
});

test("fills each drop-off up to the cap, most urgent first; a package moves as one; late is flagged", () => {
  const orders = [
    order("a", 8, [11, 7]),
    order("b", 8, [11, 8]),
    order("c", 6, [11, 7]), // 8 + 6 = 14 fits Monday with a; b (8) would make 22
    order("d", 3, [11, 20]),
    order("e", 2, [11, 20], { shipWith: "d" }), // rides with d
  ];
  const plan = planShipments(orders, { days: [1, 4], time: "12:00 PM", cap: 20, shipWithinDays: 3, now });
  const ids = plan.shipments.map((s) => s.orders.map((o) => o.etsyOrderId).join(""));
  assert.deepEqual(ids.slice(0, 2), ["acde", "b"]);
  assert.equal(plan.shipments[0].items, 19);
  assert.equal(plan.shipments[1].orders[0].late, true); // b was due Dec 8, goes Thu Dec 10
  assert.equal(plan.shipments[0].late, 0);
});
