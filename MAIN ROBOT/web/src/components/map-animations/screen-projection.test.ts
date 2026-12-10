import assert from "node:assert/strict";
import test from "node:test";
import {
  FOLLOW_MIN_RANGE,
  FOLLOW_ROBOT_ONLY_RANGE,
  followFraming,
  groundOffsetToScreen,
  overlayZoomScale,
  pixelsPerMeter,
  projectRelativeToAnchors,
  routeFraming,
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

test("overlay ground geometry scales with the map's current zoom range", () => {
  assert.equal(overlayZoomScale(1_000, 500), 2);
  assert.equal(overlayZoomScale(1_000, 2_000), 0.5);
  assert.equal(overlayZoomScale(1_000, 0), 1);
});

test("follow framing centres between robot and fire and zooms to fit", () => {
  const fire = { latitude: origin.latitude + metersNorth * 20, longitude: origin.longitude };
  const framing = followFraming(origin, fire);
  assert.ok(Math.abs(framing.center.latitude - (origin.latitude + fire.latitude) / 2) < 1e-9);
  assert.ok(framing.range > FOLLOW_MIN_RANGE);
  assert.equal(followFraming(origin, null).range, FOLLOW_ROBOT_ONLY_RANGE);
  assert.equal(followFraming(origin, origin).range, FOLLOW_MIN_RANGE);
});

test("route framing includes bends outside the direct robot-to-fire line", () => {
  const north = { latitude: origin.latitude + metersNorth, longitude: origin.longitude };
  const routeBend = {
    latitude: origin.latitude + metersNorth,
    longitude: origin.longitude + metersNorth,
  };
  const framing = routeFraming([origin, north, routeBend]);
  const directFraming = followFraming(origin, north);

  assert.ok(framing.center.latitude > origin.latitude);
  assert.ok(framing.center.longitude > origin.longitude);
  assert.ok(framing.range > directFraming.range);
});

test("projects the animated truck and route through one shared screen transform", () => {
  const fire = { latitude: origin.latitude, longitude: origin.longitude + metersNorth };
  const robotScreen = { x: 120, y: 460 };
  const fireScreen = { x: 900, y: 160 };
  const midpoint = {
    latitude: (origin.latitude + fire.latitude) / 2,
    longitude: (origin.longitude + fire.longitude) / 2,
  };

  const projected = projectRelativeToAnchors(
    midpoint,
    origin,
    fire,
    robotScreen,
    fireScreen,
    37,
    58,
  );

  assert.ok(Math.abs(projected.x - (robotScreen.x + fireScreen.x) / 2) < 0.01);
  assert.ok(Math.abs(projected.y - (robotScreen.y + fireScreen.y) / 2) < 0.01);
});
