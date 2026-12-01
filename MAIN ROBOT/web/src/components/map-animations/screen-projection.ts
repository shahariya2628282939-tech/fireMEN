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
