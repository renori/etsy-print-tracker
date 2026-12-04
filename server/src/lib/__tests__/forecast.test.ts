import test from "node:test";
import assert from "node:assert/strict";
import { detectClosures } from "../forecast.js";

test("a run of 4+ days with no orders counts as a closure; shorter quiet spells don't", () => {
  const days = new Set<string>();
  const add = (from: string, to: string) => {
    for (let d = new Date(`${from}T12:00:00`); d <= new Date(`${to}T12:00:00`); d = new Date(d.getTime() + 86_400_000))
      days.add(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`);
  };
  add("2026-11-01", "2026-11-10");
  add("2026-11-13", "2026-11-20"); // 2 quiet days (11th, 12th): not a closure
  add("2026-12-02", "2026-12-04"); // Nov 21 – Dec 1 closed
  assert.deepEqual(detectClosures(days, new Date("2026-11-01T12:00:00"), new Date("2026-12-05T12:00:00")), [{ from: "2026-11-21", to: "2026-12-01", days: 11 }]);
});
