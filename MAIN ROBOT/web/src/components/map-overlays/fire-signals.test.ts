import assert from "node:assert/strict";
import test from "node:test";
import { collectActiveFireSignals } from "./fire-signals";
import type { TelemetryUpdate } from "@/lib/protocol";

function telemetry(
  robotId: string,
  fireDetected: boolean,
  latitude: number,
): TelemetryUpdate {
  return {
    robotId,
    sensors: { right: 4095, front: 4095, left: 4095 },
    gps: { latitude: 23, longitude: 90 },
    pump: false,
    mode: "manual",
    receivedAt: 9_000,
    fireDetected,
    fireLocation: { latitude, longitude: 90 },
  };
}

test("collects multiple fresh fire locations and excludes inactive, stale, and invalid reports", () => {
  const active = collectActiveFireSignals(
    [
      telemetry("robot-a", true, 23.1),
      telemetry("robot-b", true, 23.2),
      telemetry("robot-c", false, 23.3),
      { ...telemetry("robot-d", true, 23.4), receivedAt: 1_000 },
      telemetry("robot-e", true, 91),
    ],
    10_000,
    5_000,
  );

  assert.deepEqual(active, [
    { robotId: "robot-a", latitude: 23.1, longitude: 90 },
    { robotId: "robot-b", latitude: 23.2, longitude: 90 },
  ]);
});
