import type { TelemetryUpdate } from "../../lib/protocol";

export interface ActiveFireSignal {
  robotId: string;
  latitude: number;
  longitude: number;
}

export function collectActiveFireSignals(
  telemetry: readonly TelemetryUpdate[],
  now: number,
  staleAfterMs: number,
): ActiveFireSignal[] {
  return telemetry.flatMap((update) => {
    const location = update.fireLocation;
    if (
      update.fireDetected !== true ||
      !location ||
      now - update.receivedAt > staleAfterMs ||
      !Number.isFinite(location.latitude) ||
      !Number.isFinite(location.longitude) ||
      location.latitude < -90 ||
      location.latitude > 90 ||
      location.longitude < -180 ||
      location.longitude > 180
    ) {
      return [];
    }

    return [{ robotId: update.robotId, ...location }];
  });
}
