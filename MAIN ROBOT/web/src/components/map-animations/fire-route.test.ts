import assert from "node:assert/strict";
import test from "node:test";
import { remainingRouteFromPosition } from "../../../../../fire-overlay.js";

test("keeps the yellow route ahead of the moving truck", () => {
  const path = [
    { lat: 0, lng: 0 },
    { lat: 0, lng: 0.001 },
    { lat: 0, lng: 0.002 },
    { lat: 0, lng: 0.003 },
  ];
  const truck = { lat: 0, lng: 0.0015 };
  const remaining = remainingRouteFromPosition(
    path,
    150,
    truck,
    (
      from: { lat: number; lng: number },
      to: { lat: number; lng: number },
    ) => Math.abs(to.lng - from.lng) * 100_000,
  );

  assert.deepEqual(remaining, [truck, path[2], path[3]]);
});
