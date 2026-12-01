/**
 * Smooth robot motion for the map.
 *
 * Telemetry arrives a few times per second, but the screen redraws 30-60 times
 * per second. Drawing the marker only when telemetry arrives makes it jump.
 * `SmoothTracker` instead glides the marker from the previous reported position
 * to the newest one over (roughly) one telemetry interval, so the motion looks
 * continuous. It is deliberately free of any map SDK/React imports so it can be
 * unit tested with plain Node.
 */

export interface LatLon {
  latitude: number;
  longitude: number;
}

export interface MotionSample extends LatLon {
  /** Degrees clockwise from north, 0-360. */
  heading: number;
  /** True while the marker is still gliding toward the newest target. */
  animating: boolean;
}

const METERS_PER_DEGREE = 111_320;

/** Telemetry gaps outside this range are clamped when estimating the interval. */
export const MIN_SEGMENT_MS = 80;
export const MAX_SEGMENT_MS = 1_200;
/** A jump larger than this is a teleport (new robot / GPS reacquired): snap. */
export const SNAP_DISTANCE_METERS = 400;
/** Movement below this many meters does not change the computed heading. */
const HEADING_MIN_MOVE_METERS = 0.12;

export function distanceMeters(a: LatLon, b: LatLon): number {
  const meanLatitude = ((a.latitude + b.latitude) / 2) * (Math.PI / 180);
  const north = (b.latitude - a.latitude) * METERS_PER_DEGREE;
  const east = (b.longitude - a.longitude) * METERS_PER_DEGREE * Math.cos(meanLatitude);
  return Math.hypot(north, east);
}

/** Compass bearing in degrees (0 = north, clockwise) from `a` to `b`. */
export function bearingDegrees(a: LatLon, b: LatLon): number {
  const meanLatitude = ((a.latitude + b.latitude) / 2) * (Math.PI / 180);
  const north = (b.latitude - a.latitude) * METERS_PER_DEGREE;
  const east = (b.longitude - a.longitude) * METERS_PER_DEGREE * Math.cos(meanLatitude);
  return normalizeDegrees((Math.atan2(east, north) * 180) / Math.PI);
}

export function normalizeDegrees(value: number): number {
  return ((value % 360) + 360) % 360;
}

/** Signed shortest rotation from `from` to `to`, in the range [-180, 180). */
export function shortestAngleDelta(from: number, to: number): number {
  return ((((to - from) % 360) + 540) % 360) - 180;
}

export function lerpAngle(from: number, to: number, t: number): number {
  return normalizeDegrees(from + shortestAngleDelta(from, to) * t);
}

/** Longitude difference that never takes the long way around the antimeridian. */
function longitudeDelta(from: number, to: number): number {
  return ((to - from + 540) % 360) - 180;
}

function easeInOutSine(t: number): number {
  return -(Math.cos(Math.PI * t) - 1) / 2;
}

export class SmoothTracker {
  private from: LatLon | null = null;
  private to: LatLon | null = null;
  private startedAt = 0;
  private durationMs = 250;
  private lastArrivalAt: number | null = null;
  private heading = 0;
  private hasHeading = false;
  private lastSample: MotionSample | null = null;

  /** Forget everything (robot changed or GPS lost). */
  reset(): void {
    this.from = null;
    this.to = null;
    this.lastArrivalAt = null;
    this.hasHeading = false;
    this.lastSample = null;
  }

  hasPosition(): boolean {
    return this.to !== null;
  }

  /**
   * Feed a newly received position.
   * @param reportedHeading heading from telemetry (degrees), if the robot has a compass
   */
  setTarget(
    target: LatLon,
    now: number,
    reportedHeading?: number | null,
  ): void {
    if (!this.to) {
      this.from = { ...target };
      this.to = { ...target };
      this.startedAt = now;
      this.lastArrivalAt = now;
      this.lastSample = null;
      if (typeof reportedHeading === "number" && Number.isFinite(reportedHeading)) {
        this.heading = normalizeDegrees(reportedHeading);
        this.hasHeading = true;
      }
      return;
    }

    // Start the new glide from wherever the marker is drawn right now, so a
    // new telemetry packet never causes a visible jump.
    const current = this.sample(now);
    const gap = distanceMeters(current, target);

    if (this.lastArrivalAt !== null) {
      const interval = Math.min(
        Math.max(now - this.lastArrivalAt, MIN_SEGMENT_MS),
        MAX_SEGMENT_MS,
      );
      // Exponential average keeps the glide length steady despite network jitter.
      this.durationMs = this.durationMs * 0.7 + interval * 0.3;
    }
    this.lastArrivalAt = now;

    if (gap > SNAP_DISTANCE_METERS) {
      this.from = { ...target };
      this.to = { ...target };
      this.startedAt = now;
      this.lastSample = null;
      return;
    }

    if (gap >= HEADING_MIN_MOVE_METERS) {
      // Face the direction of travel; the compass heading (if any) wins when given.
      const travel = bearingDegrees(current, target);
      this.heading = travel;
      this.hasHeading = true;
    }
    if (typeof reportedHeading === "number" && Number.isFinite(reportedHeading)) {
      this.heading = normalizeDegrees(reportedHeading);
      this.hasHeading = true;
    }

    this.from = { latitude: current.latitude, longitude: current.longitude };
    this.to = { ...target };
    this.startedAt = now;
  }

  private isStill(): boolean {
    return (
      !this.from ||
      !this.to ||
      (this.from.latitude === this.to.latitude &&
        this.from.longitude === this.to.longitude)
    );
  }

  /** Where to draw the marker at time `now` (milliseconds, any monotonic clock). */
  sample(now: number): MotionSample {
    if (!this.from || !this.to) {
      return { latitude: 0, longitude: 0, heading: 0, animating: false };
    }
    const progress = Math.min(
      Math.max((now - this.startedAt) / this.durationMs, 0),
      1,
    );
    const eased = easeInOutSine(progress);
    const latitude =
      this.from.latitude + (this.to.latitude - this.from.latitude) * eased;
    let longitude =
      this.from.longitude +
      longitudeDelta(this.from.longitude, this.to.longitude) * eased;
    longitude = ((longitude + 540) % 360) - 180;
    const sample: MotionSample = {
      latitude,
      longitude,
      heading: this.hasHeading
        ? this.lastSample
          ? lerpAngle(this.lastSample.heading, this.heading, 0.25)
          : this.heading
        : 0,
      animating: progress < 1 && !this.isStill(),
    };
    this.lastSample = sample;
    return sample;
  }
}

/** Fixed-size breadcrumb trail of where the robot has been. */
export class TrailBuffer {
  private points: LatLon[] = [];

  constructor(
    private readonly minStepMeters = 0.6,
    private readonly maxPoints = 240,
  ) {}

  clear(): void {
    this.points = [];
  }

  get length(): number {
    return this.points.length;
  }

  /** Returns true when the point was added (i.e. the trail changed). */
  add(point: LatLon): boolean {
    const last = this.points[this.points.length - 1];
    if (last && distanceMeters(last, point) < this.minStepMeters) return false;
    this.points.push({ latitude: point.latitude, longitude: point.longitude });
    if (this.points.length > this.maxPoints) this.points.shift();
    return true;
  }

  /** Copy of the trail, oldest point first. */
  snapshot(): LatLon[] {
    return this.points.slice();
  }
}

/**
 * Pulse value 0..1 for the fire ring. `periodMs` is one full breathe in/out.
 */
export function pulse01(nowMs: number, periodMs: number): number {
  return 0.5 + 0.5 * Math.sin((nowMs * Math.PI * 2) / periodMs);
}
