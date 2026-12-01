import assert from "node:assert/strict";
import test from "node:test";
import {
  advanceFirePhase,
  completeFirePhase,
  FIRE_EXTINGUISH_DURATION_MS,
  INITIAL_FIRE_PHASE,
} from "./fire-phase";

test("fire phase tracks, sprays, then extinguishes after the spray duration", () => {
  const key = "22.3,91.8";
  const tracking = advanceFirePhase(INITIAL_FIRE_PHASE, key, true, false, 1_000);
  assert.equal(tracking.phase, "tracking");

  const spraying = advanceFirePhase(tracking, key, true, true, 2_000);
  assert.equal(spraying.phase, "spraying");
  assert.equal(spraying.sprayingStartedAt, 2_000);

  const extinguished = advanceFirePhase(
    spraying,
    key,
    true,
    true,
    2_000 + FIRE_EXTINGUISH_DURATION_MS,
  );
  assert.equal(extinguished.phase, "out");
});

test("a new fire or a lost signal resets the extinguishing phase", () => {
  const spraying = advanceFirePhase(INITIAL_FIRE_PHASE, "fire-1", true, true, 500);
  const nextFire = advanceFirePhase(spraying, "fire-2", true, false, 600);
  assert.deepEqual(nextFire, {
    fireKey: "fire-2",
    phase: "tracking",
    sprayingStartedAt: null,
  });
  assert.deepEqual(
    advanceFirePhase(nextFire, "", false, false, 700),
    INITIAL_FIRE_PHASE,
  );
});

test("a fire signal that stops mid-spray is treated as extinguished and a refire starts fresh", () => {
  const key = "22.3,91.8";
  const spraying = advanceFirePhase(INITIAL_FIRE_PHASE, key, true, true, 1_000);
  const done = completeFirePhase(spraying);
  assert.equal(done.phase, "out");
  const refire = advanceFirePhase(done, key, true, false, 20_000);
  assert.equal(refire.phase, "tracking");
});

test("a fire signal that stops before spraying simply clears the marker", () => {
  const tracking = advanceFirePhase(INITIAL_FIRE_PHASE, "k", true, false, 0);
  assert.equal(completeFirePhase(tracking).phase, "idle");
});
