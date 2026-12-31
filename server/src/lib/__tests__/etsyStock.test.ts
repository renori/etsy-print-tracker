import { test } from "node:test";
import assert from "node:assert/strict";
import { allocate, withQuantities } from "../../etsy/stock.js";

test("allocate gives every option a sale first, then splits by pace", () => {
  const r = allocate(10, [
    { optionKey: "grip", perSale: 1, pace: 2 },
    { optionKey: "combo", perSale: 1, pace: 0.5 },
    { optionKey: "new", perSale: 1, pace: 0 },
  ]);
  assert.equal([...r.values()].reduce((a, b) => a + b, 0), 10);
  assert.ok(r.get("grip")! > r.get("combo")!);
  assert.ok(r.get("new")! >= 1);
});

test("allocate never hands out more than the room", () => {
  const r = allocate(2, [
    { optionKey: "a", perSale: 1, pace: 1 },
    { optionKey: "b", perSale: 1, pace: 3 },
    { optionKey: "c", perSale: 2, pace: 5 },
  ]);
  assert.equal(r.get("c"), 1); // busiest first: c takes both units
  assert.equal(r.get("a")! + r.get("b")!, 0);
  assert.deepEqual([...allocate(0, [{ optionKey: "a", perSale: 1, pace: 1 }]).values()], [0]);
});

test("withQuantities changes only quantities and keeps everything else", () => {
  const inv = {
    products: [
      { sku: "A", property_values: [{ property_id: 513, property_name: "Style", value_ids: [1], values: ["Cover Only"] }], offerings: [{ quantity: 3, is_enabled: true, price: { amount: 1999, divisor: 100 }, readiness_state_id: 77 }] },
      { sku: "B", property_values: [{ property_id: 513, property_name: "Style", value_ids: [2], values: ["Half Back Combo"] }], offerings: [{ quantity: 4, is_enabled: true, price: { amount: 4999, divisor: 100 } }] },
      { is_deleted: true, property_values: [], offerings: [] },
    ],
    quantity_on_property: [513],
    price_on_property: [513],
  };
  const body = withQuantities(inv, new Map([[JSON.stringify([{ name: "Style", value: "Cover Only" }]), 9]])) as any;
  assert.equal(body.products.length, 2);
  assert.deepEqual(body.products[0].offerings[0], { price: 19.99, quantity: 9, is_enabled: true, readiness_state_id: 77 });
  assert.equal(body.products[1].offerings[0].quantity, 4);
  assert.equal(body.products[1].sku, "B");
  assert.deepEqual(body.quantity_on_property, [513]);
  assert.deepEqual(body.price_on_property, [513]);
});

test("allocate respects a per-option max and gives the rest to others", () => {
  const r = allocate(10, [
    { optionKey: "cover", perSale: 1, pace: 0 },
    { optionKey: "halfCombo", perSale: 1, pace: 0, max: 1 },
    { optionKey: "fullCombo", perSale: 1, pace: 0 },
  ]);
  assert.equal(r.get("halfCombo"), 1);
  assert.equal(r.get("cover")! + r.get("fullCombo")!, 9);
});
