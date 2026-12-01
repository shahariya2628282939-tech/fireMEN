import assert from "node:assert/strict";
import test from "node:test";
import {
  isMovementCommand,
  isRobotCommandable,
  parseControlCommand,
  parseControlCommandRequest,
  parseRobotId,
  parseRobotMissionAck,
  parseSimulatorFireRequest,
  parseSimulatorStartRequest,
  parseMissionCommandRequest,
  parseMissionHeartbeat,
  parseTelemetry,
} from "./protocol.js";

const validTelemetry = {
  sensors: { right: 12, front: 900, left: 4095 },
  gps: { latitude: 37.7749, longitude: -122.4194 },
  pump: false,
  mode: "manual",
};

test("accepts valid telemetry and trims the mode", () => {
  assert.deepEqual(
    parseTelemetry({ ...validTelemetry, mode: " manual " }),
    { ...validTelemetry, mode: "manual" },
  );
});

test("accepts a missing GPS fix only when both coordinates are null", () => {
  assert.deepEqual(
    parseTelemetry({
      ...validTelemetry,
      gps: { latitude: null, longitude: null },
    })?.gps,
    { latitude: null, longitude: null },
  );
  assert.equal(
    parseTelemetry({
      ...validTelemetry,
      gps: { latitude: null, longitude: 2 },
    }),
    null,
  );
});

test("normalizes the standard device telemetry packet", () => {
  assert.deepEqual(
    parseTelemetry({
      robot_id: "robot-1",
      lat: 22.35,
      lng: 91.82,
      heading: 90,
      speed: 0.3,
      battery: 84,
      fire_detected: true,
      fire_lat: 22.351,
      fire_lng: 91.821,
      status: "navigating",
      timestamp: "2026-11-21T21:00:00.000Z",
      sensors: { right: 4095, front: 900, left: 4095 },
      pump: false,
      mode: "autopilot",
    }),
    {
      robotId: "robot-1",
      gps: { latitude: 22.35, longitude: 91.82 },
      heading: 90,
      speed: 0.3,
      battery: 84,
      fireDetected: true,
      fireLocation: { latitude: 22.351, longitude: 91.821 },
      status: "navigating",
      timestamp: "2026-11-21T21:00:00.000Z",
      sensors: { right: 4095, front: 900, left: 4095 },
      pump: false,
      mode: "autopilot",
    },
  );
});

test("validates simulator IDs and optional reported movement", () => {
  assert.deepEqual(
    parseSimulatorStartRequest({ deviceId: "test-device", robotId: "test-robot" }),
    { deviceId: "test-device", robotId: "test-robot" },
  );
  assert.equal(
    parseSimulatorStartRequest({ deviceId: "../device", robotId: "test-robot" }),
    null,
  );
  assert.deepEqual(
    parseSimulatorFireRequest({
      robotId: "test-robot",
      active: true,
      direction: "FRONT",
    }),
    { robotId: "test-robot", active: true, direction: "FRONT" },
  );
  assert.equal(
    parseSimulatorFireRequest({
      robotId: "test-robot",
      active: true,
      direction: "UP",
    }),
    null,
  );
  assert.equal(
    parseTelemetry({ ...validTelemetry, movement: "FORWARD" })?.movement,
    "FORWARD",
  );
  assert.equal(parseTelemetry({ ...validTelemetry, movement: "FLY" }), null);
});

test("validates waypoint mission commands and device acknowledgements", () => {
  const commandId = "123e4567-e89b-42d3-a456-426614174000";
  assert.deepEqual(
    parseMissionCommandRequest({
      command_id: commandId,
      robot_id: "robot-1",
      action: "goto_waypoint",
      target_lat: 22.35,
      target_lng: 91.82,
      max_speed: 0.4,
    }),
    {
      command_id: commandId,
      robot_id: "robot-1",
      action: "goto_waypoint",
      target_lat: 22.35,
      target_lng: 91.82,
      max_speed: 0.4,
    },
  );
  assert.equal(
    parseMissionCommandRequest({
      command_id: commandId,
      robot_id: "robot-1",
      action: "goto_waypoint",
      target_lat: 22.35,
      target_lng: 91.82,
      max_speed: 0.6,
    }),
    null,
  );
  assert.equal(
    parseMissionCommandRequest({
      command_id: commandId,
      robot_id: "robot-1",
      action: "goto_waypoint",
      target_lat: 22.35,
      max_speed: 0.2,
    }),
    null,
  );
  assert.deepEqual(
    parseRobotMissionAck({
      command_id: commandId,
      robot_id: "robot-1",
      status: "completed",
    }),
    { command_id: commandId, robot_id: "robot-1", status: "completed" },
  );
  assert.equal(
    parseRobotMissionAck({
      command_id: commandId,
      robot_id: "robot-1",
      status: "queued",
    }),
    null,
  );
  assert.deepEqual(
    parseMissionHeartbeat({
      command_id: commandId,
      robot_id: "robot-1",
    }),
    { command_id: commandId, robot_id: "robot-1" },
  );
  assert.equal(
    parseMissionHeartbeat({
      command_id: "not-a-command-id",
      robot_id: "robot-1",
    }),
    null,
  );
});

test("rejects out-of-range readings, coordinates, and malformed telemetry", () => {
  assert.equal(
    parseTelemetry({
      ...validTelemetry,
      sensors: { ...validTelemetry.sensors, front: 4096 },
    }),
    null,
  );
  assert.equal(
    parseTelemetry({
      ...validTelemetry,
      gps: { latitude: 91, longitude: 0 },
    }),
    null,
  );
  assert.equal(parseTelemetry(null), null);
});

test("allows only documented control commands", () => {
  assert.equal(parseControlCommand("PUMP_ON"), "PUMP_ON");
  assert.equal(parseControlCommand("AUTOPILOT_ON"), "AUTOPILOT_ON");
  assert.equal(parseControlCommand("PUMP-ON"), null);
  assert.equal(isMovementCommand("FORWARD"), true);
  assert.equal(isMovementCommand("STOP"), false);
});

test("keeps monitor-only and not-yet-reported robots non-commandable", () => {
  assert.equal(isRobotCommandable(undefined), false);
  assert.equal(isRobotCommandable({ mode: "MONITOR" }), false);
  assert.equal(isRobotCommandable({ mode: "manual" }), true);
});

test("validates robot IDs and robot-targeted control commands", () => {
  assert.equal(parseRobotId("unit-02"), "unit-02");
  assert.equal(parseRobotId("../unit"), null);
  assert.deepEqual(
    parseControlCommandRequest({ robotId: "unit-02", command: "AUTOPILOT_ON" }),
    { robotId: "unit-02", command: "AUTOPILOT_ON" },
  );
  assert.equal(
    parseControlCommandRequest({ robotId: "unit-02", command: "DELETE" }),
    null,
  );
});
