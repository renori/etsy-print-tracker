import { test } from "node:test";
import assert from "node:assert/strict";
import { typical } from "../partPricing.js";

test("typical takes the most common value, else the median", () => {
  assert.equal(typical([14.72, 14.72, 13, 14.72], 2), 14.72);
  assert.equal(typical([1, 2, 3]), 2);
  assert.equal(typical([1, 2, 3, 4]), 2.5);
  assert.equal(typical([0, 0]), null); // zeros mean "not filled in"
});
