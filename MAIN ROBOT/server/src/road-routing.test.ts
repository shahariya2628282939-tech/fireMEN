import assert from "node:assert/strict";
import test from "node:test";
import { advanceDrivingRoute, parseDrivingRoute } from "./road-routing.js";

test("parses a road route as latitude-longitude waypoints", () => {
  const route = parseDrivingRoute({
    code: "Ok",
    waypoints: [{ distance: 4 }, { distance: 7 }],
    routes: [{
      geometry: {
        coordinates: [
          [91.78, 22.35],
          [91.780000001, 22.35],
          [91.79, 22.36],
        ],
      },
    }],
  });

  assert.deepEqual(route.coordinates, [
    { latitude: 22.35, longitude: 91.78 },
    { latitude: 22.36, longitude: 91.79 },
  ]);
  assert.equal(route.startSnapDistanceMeters, 4);
  assert.equal(route.endSnapDistanceMeters, 7);
});

test("advances on each road segment and updates its bearing at a turn", () => {
  const path = [
    { latitude: 0, longitude: 0 },
    { latitude: 0, longitude: 0.001 },
    { latitude: 0.001, longitude: 0.001 },
  ];
  const progress = advanceDrivingRoute(path, 0, path[0], 150);

  assert.equal(progress.waypointIndex, 1);
  assert.ok(Math.abs(progress.location.longitude - path[1].longitude) < 1e-9);
  assert.ok(progress.location.latitude > path[1].latitude);
  assert.ok(Math.abs(progress.heading) < 1, `bearing ${progress.heading} should be north`);
});

test("rejects a missing route instead of allowing straight-line movement", () => {
  assert.throws(
    () => parseDrivingRoute({ code: "NoRoute", routes: [], waypoints: [] }),
    /no drivable route/,
  );
});

test("rejects route endpoints too far from the requested locations", () => {
  assert.throws(
    () => parseDrivingRoute({
      code: "Ok",
      waypoints: [{ distance: 101 }, { distance: 0 }],
      routes: [{ geometry: { coordinates: [[91.78, 22.35], [91.79, 22.36]] } }],
    }),
    /too far from a drivable road/,
  );
});
