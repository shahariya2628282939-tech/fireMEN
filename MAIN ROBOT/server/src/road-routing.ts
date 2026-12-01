import type { Coordinates } from "./protocol.js";

const EARTH_RADIUS_METERS = 6_371_000;
const MAX_SNAP_DISTANCE_METERS = 100;
const ROUTE_TIMEOUT_MS = 8_000;

export interface DrivingRoute {
  coordinates: Coordinates[];
  startSnapDistanceMeters: number;
  endSnapDistanceMeters: number;
}

export interface DrivingRouteProgress {
  location: Coordinates;
  waypointIndex: number;
  heading: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCoordinate(value: unknown): value is [number, number] {
  return (
    Array.isArray(value) &&
    typeof value[0] === "number" &&
    Number.isFinite(value[0]) &&
    value[0] >= -180 &&
    value[0] <= 180 &&
    typeof value[1] === "number" &&
    Number.isFinite(value[1]) &&
    value[1] >= -90 &&
    value[1] <= 90
  );
}

function distanceMeters(first: Coordinates, second: Coordinates): number {
  const radians = Math.PI / 180;
  const latitudeDelta = (second.latitude - first.latitude) * radians;
  const longitudeDelta = (second.longitude - first.longitude) * radians;
  const meanLatitude = ((first.latitude + second.latitude) / 2) * radians;
  return Math.hypot(
    latitudeDelta * EARTH_RADIUS_METERS,
    longitudeDelta * EARTH_RADIUS_METERS * Math.cos(meanLatitude),
  );
}

function bearingDegrees(from: Coordinates, to: Coordinates): number {
  const radians = Math.PI / 180;
  const bearing =
    Math.atan2(
      (to.longitude - from.longitude) *
        Math.cos(((from.latitude + to.latitude) / 2) * radians),
      to.latitude - from.latitude,
    ) / radians;
  return (bearing + 360) % 360;
}

export function advanceDrivingRoute(
  path: Coordinates[],
  waypointIndex: number,
  location: Coordinates,
  distance: number,
): DrivingRouteProgress {
  let current = location;
  let index = waypointIndex;
  let remaining = distance;
  let heading = 0;

  while (remaining > 0 && index < path.length - 1) {
    const destination = path[index + 1];
    const segmentLength = distanceMeters(current, destination);
    if (segmentLength <= 0.01) {
      current = destination;
      index += 1;
      continue;
    }

    heading = bearingDegrees(current, destination);
    const segmentDistance = Math.min(remaining, segmentLength);
    const progress = segmentDistance / segmentLength;
    const longitudeDelta = ((destination.longitude - current.longitude + 540) % 360) - 180;
    current = {
      latitude: current.latitude + (destination.latitude - current.latitude) * progress,
      longitude:
        ((current.longitude + longitudeDelta * progress + 540) % 360) - 180,
    };
    remaining -= segmentDistance;
    if (segmentLength - segmentDistance <= 0.01) {
      index += 1;
      current = destination;
    }
  }

  return { location: current, waypointIndex: index, heading };
}

export function parseDrivingRoute(payload: unknown): DrivingRoute {
  if (!isRecord(payload) || payload.code !== "Ok") {
    throw new Error("Road routing returned no drivable route.");
  }

  const routes = payload.routes;
  const waypoints = payload.waypoints;
  const route = Array.isArray(routes) ? routes[0] : null;
  const geometry = isRecord(route) ? route.geometry : null;
  const coordinates = isRecord(geometry) ? geometry.coordinates : null;
  if (!Array.isArray(coordinates) || coordinates.length < 2) {
    throw new Error("Road routing returned an incomplete road path.");
  }

  const parsedCoordinates: Coordinates[] = [];
  for (const point of coordinates) {
    if (!isCoordinate(point)) {
      throw new Error("Road routing returned invalid road coordinates.");
    }
    const [longitude, latitude] = point;
    const previous = parsedCoordinates[parsedCoordinates.length - 1];
    if (!previous || distanceMeters(previous, { latitude, longitude }) > 0.01) {
      parsedCoordinates.push({ latitude, longitude });
    }
  }
  if (parsedCoordinates.length < 2) {
    throw new Error("Road routing returned a path with no drivable distance.");
  }

  if (!Array.isArray(waypoints) || waypoints.length < 2) {
    throw new Error("Road routing did not return road-snap distances.");
  }
  const startDistance = isRecord(waypoints[0]) ? waypoints[0].distance : null;
  const endDistance = isRecord(waypoints[1]) ? waypoints[1].distance : null;
  if (
    typeof startDistance !== "number" ||
    !Number.isFinite(startDistance) ||
    typeof endDistance !== "number" ||
    !Number.isFinite(endDistance)
  ) {
    throw new Error("Road routing returned invalid road-snap distances.");
  }
  if (startDistance > MAX_SNAP_DISTANCE_METERS || endDistance > MAX_SNAP_DISTANCE_METERS) {
    throw new Error("The requested location is too far from a drivable road.");
  }

  return {
    coordinates: parsedCoordinates,
    startSnapDistanceMeters: startDistance,
    endSnapDistanceMeters: endDistance,
  };
}

export async function fetchDrivingRoute(
  start: Coordinates,
  end: Coordinates,
  routingUrl = process.env.OSRM_ROUTING_URL ?? "https://router.project-osrm.org",
): Promise<DrivingRoute> {
  const baseUrl = routingUrl.replace(/\/+$/, "");
  const url = new URL(
    `/route/v1/driving/${start.longitude},${start.latitude};${end.longitude},${end.latitude}?overview=full&geometries=geojson&steps=false`,
    baseUrl,
  );
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), ROUTE_TIMEOUT_MS);

  try {
    const response = await fetch(url, {
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`Road routing returned HTTP ${response.status}.`);
    }
    return parseDrivingRoute(await response.json());
  } catch (error) {
    if (controller.signal.aborted) {
      throw new Error("Road routing timed out; the mission was not started.");
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}
