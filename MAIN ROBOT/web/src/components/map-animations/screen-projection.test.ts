import assert from "node:assert/strict";
import test from "node:test";
import {
  FOLLOW_MIN_RANGE,
  FOLLOW_ROBOT_ONLY_RANGE,
  followFraming,
  groundOffsetToScreen,
  pixelsPerMeter,
} from "./screen-projection";

const origin = { latitude: 23.8, longitude: 90.4 };
const metersNorth = 100 / 111_195;

test("a target to the north is straight up when the camera faces north", () => {
  const offset = groundOffsetToScreen(
    origin,
    { latitude: origin.latitude + metersNorth, longitude: origin.longitude },
    0,
    0,
    1,
  );
  assert.ok(Math.abs(offset.x) < 0.01);
  assert.ok(Math.abs(offset.y + 100) < 0.5);
  assert.ok(Math.abs(offset.meters - 100) < 0.5);
});

test("facing east (heading 90) a northern target is to the screen's left", () => {
  const offset = groundOffsetToScreen(
    origin,
    { latitude: origin.latitude + metersNorth, longitude: origin.longitude },
    90,
    0,
    1,
  );
  assert.ok(Math.abs(offset.x + 100) < 0.5);
  assert.ok(Math.abs(offset.y) < 0.5);
});

test("tilt foreshortens the vertical axis only", () => {
  const north = { latitude: origin.latitude + metersNorth, longitude: origin.longitude };
  const flat = groundOffsetToScreen(origin, north, 0, 0, 1);
  const tilted = groundOffsetToScreen(origin, north, 0, 60, 1);
  assert.ok(Math.abs(tilted.y) < Math.abs(flat.y) * 0.6);
});

test("pixelsPerMeter grows as the camera gets closer", () => {
  assert.ok(pixelsPerMeter(800, 150) > pixelsPerMeter(800, 600));
});

test("follow framing centres between robot and fire and zooms to fit", () => {
  const fire = { latitude: origin.latitude + metersNorth * 20, longitude: origin.longitude };
  const framing = followFraming(origin, fire);
  assert.ok(Math.abs(framing.center.latitude - (origin.latitude + fire.latitude) / 2) < 1e-9);
  assert.ok(framing.range > FOLLOW_MIN_RANGE);
  assert.equal(followFraming(origin, null).range, FOLLOW_ROBOT_ONLY_RANGE);
  assert.equal(followFraming(origin, origin).range, FOLLOW_MIN_RANGE);
});
