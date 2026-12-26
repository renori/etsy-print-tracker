import { test } from "node:test";
import assert from "node:assert/strict";
import { combosOf, optionsOf } from "../../etsy/listings.js";

test("combosOf keeps buyable option combinations and decodes entities", () => {
  const combos = combosOf({
    products: [
      { property_values: [{ property_name: "Style", values: ["Full Back"] }, { property_name: "Color", values: ["Black"] }] },
      { property_values: [{ property_name: "Style", values: ["Half &amp; Half"] }, { property_name: "Color", values: ["Black"] }] },
      { is_deleted: true, property_values: [{ property_name: "Style", values: ["Gone"] }] },
      { offerings: [{ is_enabled: false }], property_values: [{ property_name: "Style", values: ["Off"] }] },
      { property_values: [{ property_name: "Style", values: ["Full Back"] }, { property_name: "Color", values: ["Black"] }] },
    ],
  });
  assert.deepEqual(combos, [
    [{ name: "Style", value: "Full Back" }, { name: "Color", value: "Black" }],
    [{ name: "Style", value: "Half & Half" }, { name: "Color", value: "Black" }],
  ]);
  assert.deepEqual(optionsOf(combos), [
    { name: "Style", values: ["Full Back", "Half & Half"] },
    { name: "Color", values: ["Black"] },
  ]);
});

test("a listing without variations is one empty combination", () => {
  assert.deepEqual(combosOf({ products: [{ property_values: [] }] }), [[]]);
  assert.deepEqual(combosOf(null), [[]]);
});
