import type { LatLon } from "./smooth-motion";

const EARTH_RADIUS_METERS = 6_371_000;
/** Vertical field of view of the Google 3D map camera (approximate). */
const CAMERA_VERTICAL_FOV_DEGREES = 35;

export interface ScreenOffset {
  /** Pixels to the right of the origin. */
  x: number;
  /** Pixels below the origin (screen coordinates, y grows downward). */
  y: number;
  /** Ground distance in metres. */
  meters: number;
}

export interface ScreenPoint {
  x: number;
  y: number;
}

/** Projects a coordinate through the same screen transform as the robot/fire anchors. */
export function projectRelativeToAnchors(
  point: LatLon,
  robot: LatLon,
  fire: LatLon,
  robotScreen: ScreenPoint,
  fireScreen: ScreenPoint,
  heading: number,
  tilt: number,
): ScreenPoint {
  const radians = Math.PI / 180;
  const screenDelta = (latitude: number, longitude: number) => {
    const meanLatitude = ((latitude + robot.latitude) / 2) * radians;
    const east =
      (longitude - robot.longitude) *
      radians *
      EARTH_RADIUS_METERS *
      Math.cos(meanLatitude);
    const north = (latitude - robot.latitude) * radians * EARTH_RADIUS_METERS;
    return {
      x: east * Math.cos(heading * radians) - north * Math.sin(heading * radians),
      y:
        -(north * Math.cos(heading * radians) + east * Math.sin(heading * radians)) *
        Math.cos(tilt * radians),
    };
  };

  const fireDelta = screenDelta(fire.latitude, fire.longitude);
  const actualX = fireScreen.x - robotScreen.x;
  const actualY = fireScreen.y - robotScreen.y;
  const expectedLength = Math.hypot(fireDelta.x, fireDelta.y);
  const actualLength = Math.hypot(actualX, actualY);
  const scale = expectedLength > 0 ? actualLength / expectedLength : 1;
  const rotationCos =
    expectedLength > 0 && actualLength > 0
      ? (fireDelta.x * actualX + fireDelta.y * actualY) /
        (expectedLength * actualLength)
      : 1;
  const rotationSin =
    expectedLength > 0 && actualLength > 0
      ? (fireDelta.x * actualY - fireDelta.y * actualX) /
        (expectedLength * actualLength)
      : 0;
  const pointDelta = screenDelta(point.latitude, point.longitude);

  return {
    x:
      robotScreen.x +
      (pointDelta.x * rotationCos - pointDelta.y * rotationSin) * scale,
    y:
      robotScreen.y +
      (pointDelta.x * rotationSin + pointDelta.y * rotationCos) * scale,
  };
}

/** Approximate screen pixels covered by one metre at the camera's look-at point. */
export function pixelsPerMeter(viewportHeight: number, range: number): number {
  const halfFov = (CAMERA_VERTICAL_FOV_DEGREES / 2) * (Math.PI / 180);
  return viewportHeight / 2 / (Math.max(range, 1) * Math.tan(halfFov));
}

/**
 * Where `to` appears on screen relative to `from`, for a camera looking along
 * `heading` (0 = north, clockwise) and tilted `tilt` degrees from straight down.
 * Markers are screen-aligned billboards, so the spray needs this to point at the
 * fire however the map is rotating.
 */
export function groundOffsetToScreen(
  from: LatLon,
  to: LatLon,
  heading: number,
  tilt: number,
  pxPerMeter: number,
): ScreenOffset {
  const radians = Math.PI / 180;
  const meanLatitude = ((from.latitude + to.latitude) / 2) * radians;
  const north = (to.latitude - from.latitude) * radians * EARTH_RADIUS_METERS;
  const east =
    (to.longitude - from.longitude) * radians * EARTH_RADIUS_METERS * Math.cos(meanLatitude);
  const h = heading * radians;
  const right = east * Math.cos(h) - north * Math.sin(h);
  const up = north * Math.cos(h) + east * Math.sin(h);
  const foreshortening = Math.max(0.25, Math.cos(Math.min(Math.max(tilt, 0), 80) * radians));
  return {
    x: right * pxPerMeter,
    y: -up * pxPerMeter * foreshortening,
    meters: Math.hypot(north, east),
  };
}

export interface FollowFraming {
  center: LatLon;
  range: number;
}

export const FOLLOW_MIN_RANGE = 150;
export const FOLLOW_MAX_RANGE = 6_000;
export const FOLLOW_ROBOT_ONLY_RANGE = 700;

/** Relative world scale for map-anchored animation geometry at the current camera range. */
export function overlayZoomScale(referenceRange: number, currentRange: number): number {
  if (!Number.isFinite(referenceRange) || !Number.isFinite(currentRange) || currentRange <= 0) {
    return 1;
  }
  return Math.min(4, Math.max(0.12, referenceRange / currentRange));
}

/** Camera target for Follow mode: both the robot and the fire in frame, or just the robot. */
export function followFraming(robot: LatLon, fire: LatLon | null): FollowFraming {
  if (!fire) return { center: robot, range: FOLLOW_ROBOT_ONLY_RANGE };
  const radians = Math.PI / 180;
  const meanLatitude = ((robot.latitude + fire.latitude) / 2) * radians;
  const north = (fire.latitude - robot.latitude) * radians * EARTH_RADIUS_METERS;
  const east = (fire.longitude - robot.longitude) * radians * EARTH_RADIUS_METERS * Math.cos(meanLatitude);
  const distance = Math.hypot(north, east);
  return {
    center: {
      latitude: (robot.latitude + fire.latitude) / 2,
      longitude: (robot.longitude + fire.longitude) / 2,
    },
    range: Math.min(FOLLOW_MAX_RANGE, Math.max(FOLLOW_MIN_RANGE, distance * 2.1 + 110)),
  };
}

/** Frames every point in a route so the whole scene stays visible during a camera orbit. */
export function routeFraming(points: readonly LatLon[]): FollowFraming {
  const origin = points[0];
  if (!origin || points.length === 1) {
    return { center: origin ?? { latitude: 0, longitude: 0 }, range: FOLLOW_MIN_RANGE };
  }

  const radians = Math.PI / 180;
  const originLatitude = origin.latitude * radians;
  const metersPerLongitudeRadian = EARTH_RADIUS_METERS * Math.cos(originLatitude);
  const offsets = points.map((point) => ({
    east: (point.longitude - origin.longitude) * radians * metersPerLongitudeRadian,
    north: (point.latitude - origin.latitude) * radians * EARTH_RADIUS_METERS,
  }));
  const minEast = Math.min(...offsets.map((point) => point.east));
  const maxEast = Math.max(...offsets.map((point) => point.east));
  const minNorth = Math.min(...offsets.map((point) => point.north));
  const maxNorth = Math.max(...offsets.map((point) => point.north));
  const centerEast = (minEast + maxEast) / 2;
  const centerNorth = (minNorth + maxNorth) / 2;
  const radius = Math.max(
    ...offsets.map((point) => Math.hypot(point.east - centerEast, point.north - centerNorth)),
  );

  return {
    center: {
      latitude: origin.latitude + centerNorth / EARTH_RADIUS_METERS / radians,
      longitude:
        origin.longitude +
        centerEast / Math.max(metersPerLongitudeRadian, 1) / radians,
    },
    range: Math.min(
      FOLLOW_MAX_RANGE,
      Math.max(FOLLOW_MIN_RANGE, radius * 4.2 + 110),
    ),
  };
}
