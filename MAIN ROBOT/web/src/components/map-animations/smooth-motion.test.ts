import assert from "node:assert/strict";
import test from "node:test";
import {
  SmoothTracker,
  TrailBuffer,
  SNAP_DISTANCE_METERS,
  bearingDegrees,
  distanceMeters,
  lerpAngle,
  pulse01,
  shortestAngleDelta,
} from "./smooth-motion";

const ORIGIN = { latitude: 22.3569, longitude: 91.7832 };
// ~1.11 m north of ORIGIN
const ONE_METER_NORTH = { latitude: 22.3569 + 1 / 111_320, longitude: 91.7832 };

test("distance and bearing are consistent", () => {
  assert.ok(Math.abs(distanceMeters(ORIGIN, ONE_METER_NORTH) - 1) < 0.01);
  assert.ok(Math.abs(bearingDegrees(ORIGIN, ONE_METER_NORTH) - 0) < 0.5);
  const east = { latitude: ORIGIN.latitude, longitude: ORIGIN.longitude + 0.0001 };
  assert.ok(Math.abs(bearingDegrees(ORIGIN, east) - 90) < 0.5);
});

test("angles take the shortest way around", () => {
  assert.equal(shortestAngleDelta(350, 10), 20);
  assert.equal(shortestAngleDelta(10, 350), -20);
  assert.ok(Math.abs(lerpAngle(350, 10, 0.5) - 0) < 1e-9);
});

test("first position is shown immediately and does not animate", () => {
  const tracker = new SmoothTracker();
  tracker.setTarget(ORIGIN, 1000);
  const sample = tracker.sample(1000);
  assert.equal(sample.latitude, ORIGIN.latitude);
  assert.equal(sample.animating, false);
});

test("marker glides between telemetry points instead of jumping", () => {
  const tracker = new SmoothTracker();
  tracker.setTarget(ORIGIN, 0);
  tracker.setTarget(ONE_METER_NORTH, 250);

  const start = tracker.sample(250);
  const middle = tracker.sample(375);
  const end = tracker.sample(2_000);

  assert.ok(Math.abs(start.latitude - ORIGIN.latitude) < 1e-9, "starts where it was");
  assert.ok(
    middle.latitude > ORIGIN.latitude && middle.latitude < ONE_METER_NORTH.latitude,
    "is in between half way through",
  );
  assert.ok(Math.abs(end.latitude - ONE_METER_NORTH.latitude) < 1e-9, "arrives at target");
  assert.equal(end.animating, false);
});

test("a new packet mid-glide continues from the drawn position (no snap back)", () => {
  const tracker = new SmoothTracker();
  tracker.setTarget(ORIGIN, 0);
  tracker.setTarget(ONE_METER_NORTH, 250);
  const before = tracker.sample(375);
  const twoMetersNorth = {
    latitude: ORIGIN.latitude + 2 / 111_320,
    longitude: ORIGIN.longitude,
  };
  tracker.setTarget(twoMetersNorth, 375);
  const after = tracker.sample(375);
  assert.ok(distanceMeters(before, after) < 0.05);
});

test("heading follows the direction of travel", () => {
  const tracker = new SmoothTracker();
  tracker.setTarget(ORIGIN, 0);
  tracker.setTarget(ONE_METER_NORTH, 250);
  const sample = tracker.sample(260);
  const heading = sample.heading;
  assert.ok(heading < 5 || heading > 355, `heading ${heading} should be ~north`);
});

test("reported compass heading overrides computed heading", () => {
  const tracker = new SmoothTracker();
  tracker.setTarget(ORIGIN, 0, 90);
  tracker.setTarget(ONE_METER_NORTH, 250, 90);
  assert.ok(Math.abs(tracker.sample(260).heading - 90) < 1);
});

test("a huge jump snaps instead of flying across the map", () => {
  const tracker = new SmoothTracker();
  tracker.setTarget(ORIGIN, 0);
  const far = { latitude: ORIGIN.latitude + (SNAP_DISTANCE_METERS * 3) / 111_320, longitude: ORIGIN.longitude };
  tracker.setTarget(far, 250);
  const sample = tracker.sample(250);
  assert.ok(Math.abs(sample.latitude - far.latitude) < 1e-9);
  assert.equal(sample.animating, false);
});

test("crossing the antimeridian does not sweep the long way", () => {
  const tracker = new SmoothTracker();
  tracker.setTarget({ latitude: 0, longitude: 179.99995 }, 0);
  tracker.setTarget({ latitude: 0, longitude: -179.99995 }, 250);
  const middle = tracker.sample(375);
  assert.ok(Math.abs(Math.abs(middle.longitude) - 180) < 0.001, `got ${middle.longitude}`);
});

test("reset clears the tracker", () => {
  const tracker = new SmoothTracker();
  tracker.setTarget(ORIGIN, 0);
  assert.equal(tracker.hasPosition(), true);
  tracker.reset();
  assert.equal(tracker.hasPosition(), false);
});

test("trail ignores tiny moves and caps its length", () => {
  const trail = new TrailBuffer(0.6, 5);
  assert.equal(trail.add(ORIGIN), true);
  assert.equal(trail.add({ latitude: ORIGIN.latitude + 0.1 / 111_320, longitude: ORIGIN.longitude }), false);
  for (let i = 1; i <= 10; i += 1) {
    trail.add({ latitude: ORIGIN.latitude + i / 111_320, longitude: ORIGIN.longitude });
  }
  assert.equal(trail.length, 5);
  trail.clear();
  assert.equal(trail.length, 0);
});

test("pulse stays within 0..1", () => {
  for (let t = 0; t < 5000; t += 137) {
    const value = pulse01(t, 1600);
    assert.ok(value >= 0 && value <= 1);
  }
});
